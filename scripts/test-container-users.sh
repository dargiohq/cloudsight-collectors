#!/usr/bin/env bash
# Build only tracked files. No cloud settings, secrets or external runtime network.
set -euo pipefail
stage=$(mktemp -d)
cid=
cleanup() {
  if [[ -n "$cid" ]]; then docker rm -fv "$cid" >/dev/null; fi
  rm -rf -- "$stage"
}
trap cleanup EXIT
git archive HEAD | tar -x -C "$stage"
case "$(uname -m)" in
  x86_64|amd64) expected_arch=amd64 ;;
  aarch64|arm64) expected_arch=arm64 ;;
  *) echo "Unsupported runner architecture" >&2; exit 1 ;;
esac
for app in apps/aws apps/azure apps/gcp apps/openai-sync deploy/openai; do
  image="collector-check-${app##*/}:fixture"
  docker build -q -f "$stage/$app/Dockerfile" -t "$image" "$stage"
  test "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image")" = "linux/$expected_arch"
  runtime=(--network none --cap-drop ALL --security-opt no-new-privileges --read-only)
  docker run --rm "${runtime[@]}" "$image" sh -ec '
    # Check the isolated fixture namespace before starting the application.
    test -d /sys/class/net/lo
    test "$(ls -1 /sys/class/net)" = lo
    test "$(node --version)" = v22.24.0
    for tool in npm npx yarn yarnpkg corepack; do
      if command -v "$tool" >/dev/null 2>&1; then
        echo "Unexpected package manager in runtime image" >&2
        exit 1
      fi
    done
    test ! -d /usr/local/lib/node_modules/npm
    test ! -d /usr/local/lib/node_modules/corepack
    test ! -d /opt/yarn-v1.22.22
    # Capture the exact installed OS package database checksum, never raw package records.
    test -s /lib/apk/db/installed
    sha256sum /lib/apk/db/installed
    test -s /etc/ssl/certs/ca-certificates.crt
    node -e "if (require(\"node:tls\").rootCertificates.length === 0) process.exit(1)"
    test "$(id -u)" -ne 0
    test "$(id -un)" = node
    test -r /app/shared/cloudsight-client.js
    test ! -w /app
    test "$(stat -c %u /app/shared/cloudsight-client.js)" = 0
  '
  if [[ "$app" == deploy/openai ]]; then
    rc=0
    docker run --rm "${runtime[@]}" "$image" >"$stage/result" 2>&1 || rc=$?
    test "$rc" = 1
    grep -q 'OpenAI usage sync failed before ingestion could be confirmed' "$stage/result"
  else
    cid=$(docker run -d "${runtime[@]}" -e PORT=9099 "$image")
    docker exec "$cid" node --input-type=module -e '
      for(let n=0;n<40;n++){
        try{
          const r=await fetch("http://127.0.0.1:9099/health")
          if(r.ok && (await r.json()).status==="ok") process.exit(0)
        }catch{}
        await new Promise(done=>setTimeout(done,250))
      }
      process.exit(1)'
    docker rm -fv "$cid" >/dev/null
    cid=
  fi
  echo "PASS $app linux/$expected_arch"
done
