#!/usr/bin/env bash
# Check only the isolated fixture images built by test-container-users.sh.
# Never print or upload package findings from this public CI job.
set -euo pipefail
umask 077
fail() { echo 'Image package advisory gate unavailable or incomplete' >&2; exit 1; }
scratch=$(mktemp -d) || fail
trap 'rm -rf -- "$scratch"' EXIT
mkdir -p "$scratch/home" "$scratch/bin" "$scratch/cache"
case "$(uname -m)" in
  x86_64|amd64) arch=64bit; digest=c9504e6ff8184b91e8e7266c84ad8538f76347f1e5488e07cb083855883cd9a6 ;;
  aarch64|arm64) arch=ARM64; digest=fd74c0251b136a68532f1cdbe38c3a52c2da1b4f11b0b81f643babfbc36ca595 ;;
  *) fail ;;
esac
asset="trivy_0.77.0_Linux-${arch}.tar.gz"
curl -q -fLsS --proto '=https' --tlsv1.2 --max-time 120 "https://github.com/aquasecurity/trivy/releases/download/v0.77.0/$asset" -o "$scratch/$asset" >"$scratch/quiet.log" 2>&1 || fail
printf '%s  %s\n' "$digest" "$scratch/$asset" | sha256sum -c --status || fail
tar -xzf "$scratch/$asset" -C "$scratch/bin" trivy >"$scratch/quiet.log" 2>&1 || fail
scan() { env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="$scratch/home" "$scratch/bin/trivy" --quiet --config='' --cache-dir "$scratch/cache" "$@"; }
scan image --download-db-only --db-repository ghcr.io/aquasecurity/trivy-db:2 --skip-java-db-update --skip-check-update --skip-version-check >"$scratch/quiet.log" 2>&1 || fail
meta="$scratch/cache/db/metadata.json"
test -s "$scratch/cache/db/trivy.db" && test -s "$meta" || fail
jq -e '.Version==2 and (.UpdatedAt|type=="string") and (.NextUpdate|type=="string") and (.DownloadedAt|type=="string")' "$meta" >/dev/null 2>"$scratch/quiet.log" || fail
updated=$(date -u -d "$(jq -r .UpdatedAt "$meta")" +%s 2>"$scratch/quiet.log") || fail
next=$(date -u -d "$(jq -r .NextUpdate "$meta")" +%s 2>"$scratch/quiet.log") || fail
downloaded=$(date -u -d "$(jq -r .DownloadedAt "$meta")" +%s 2>"$scratch/quiet.log") || fail
now=$(date -u +%s)
(( updated <= now && now-updated <= 172800 && next > now && downloaded >= updated && downloaded <= now )) || fail
printf 'Advisory DB updated %s; next update %s; schema 2\n' "$(date -u -d "@$updated" +%FT%TZ)" "$(date -u -d "@$next" +%FT%TZ)"
# Derive expected AWS npm production package name/version pairs without logging them.
jq -ec '[.packages|to_entries[]|select(.key|startswith("node_modules/"))|select(.value.dev!=true)|{Name:(.value.name//(.key|split("node_modules/")|last)),Version:.value.version}]|unique' package-lock.json > "$scratch/expected.json" 2>"$scratch/quiet.log" || fail
jq -e 'length>0 and all(.[]; (.Name|type=="string") and (.Version|type=="string"))' "$scratch/expected.json" >/dev/null 2>"$scratch/quiet.log" || fail
expected_count=$(jq -er length "$scratch/expected.json") || fail
high=0; critical=0; os_high=0; os_critical=0; library_high=0; library_critical=0; completed=0
for component in aws azure gcp openai-sync openai; do
  image="collector-check-${component}:fixture"
  id=$(docker image inspect --format '{{.Id}}' "$image" 2>"$scratch/quiet.log") || fail
  report="$scratch/report.json"
  rm -f -- "$report"
  scan image --image-src docker --scanners vuln --pkg-types os,library --list-all-pkgs --offline-scan --skip-db-update --skip-java-db-update --skip-check-update --skip-version-check --ignorefile='' --severity HIGH,CRITICAL --exit-code 0 --format json --output "$report" "$image" >"$scratch/quiet.log" 2>&1 || fail
  jq -e --arg id "$id" --arg component "$component" '.SchemaVersion==2 and .Metadata.ImageID==$id and (.Results|type=="array") and any(.Results[]; .Class=="os-pkgs" and ((.Packages//[])|length>0)) and ($component!="aws" or any(.Results[]; .Class=="lang-pkgs" and ((.Packages//[])|length>0))) and all(.Results[]; ((.Vulnerabilities//[])|type=="array") and all((.Vulnerabilities//[])[]; .Severity=="HIGH" or .Severity=="CRITICAL"))' "$report" >/dev/null 2>"$scratch/quiet.log" || fail
  if [[ "$component" == aws ]]; then
    jq -e --slurpfile expected "$scratch/expected.json" '($expected[0] - ([.Results[]|select(.Class=="lang-pkgs")|(.Packages//[])[]|{Name,Version}]|unique))|length==0' "$report" >/dev/null 2>"$scratch/quiet.log" || fail
    printf 'AWS production lock coverage: %d/%d package name/version pairs\n' "$expected_count" "$expected_count"
  fi
  h=$(jq -er '[.Results[]|(.Vulnerabilities//[])[]|select(.Severity=="HIGH")]|length' "$report" 2>"$scratch/quiet.log") || fail
  c=$(jq -er '[.Results[]|(.Vulnerabilities//[])[]|select(.Severity=="CRITICAL")]|length' "$report" 2>"$scratch/quiet.log") || fail
  oh=$(jq -er '[.Results[]|select(.Class=="os-pkgs")|(.Vulnerabilities//[])[]|select(.Severity=="HIGH")]|length' "$report" 2>"$scratch/quiet.log") || fail
  oc=$(jq -er '[.Results[]|select(.Class=="os-pkgs")|(.Vulnerabilities//[])[]|select(.Severity=="CRITICAL")]|length' "$report" 2>"$scratch/quiet.log") || fail
  lh=$(jq -er '[.Results[]|select(.Class=="lang-pkgs")|(.Vulnerabilities//[])[]|select(.Severity=="HIGH")]|length' "$report" 2>"$scratch/quiet.log") || fail
  lc=$(jq -er '[.Results[]|select(.Class=="lang-pkgs")|(.Vulnerabilities//[])[]|select(.Severity=="CRITICAL")]|length' "$report" 2>"$scratch/quiet.log") || fail
  (( oh+lh == h && oc+lc == c )) || fail
  os_high=$((os_high+oh)); os_critical=$((os_critical+oc)); library_high=$((library_high+lh)); library_critical=$((library_critical+lc))
  high=$((high+h)); critical=$((critical+c)); completed=$((completed+1)); rm -f -- "$report"
done
printf 'Scanned %d fixture images; HIGH rows=%d CRITICAL rows=%d\n' "$completed" "$high" "$critical"
printf 'OS package rows: HIGH=%d CRITICAL=%d; language package rows: HIGH=%d CRITICAL=%d\n' "$os_high" "$os_critical" "$library_high" "$library_critical"
(( completed == 5 && high == 0 && critical == 0 ))
