#!/usr/bin/env python3
"""Offline deployment-ref regression; executes only the extracted credential-free guard."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile

import yaml

REPOSITORY = "dargiohq/cloudsight-collectors"
REF = "refs/heads/main"
PINS = {
    "actions/checkout@v4": "actions/checkout@11d5960a326750d5838078e36cf38b85af677262",
    "actions/setup-node@v4": "actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020",
    "actions/upload-artifact@v4": "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02",
}


class StrictLoader(yaml.BaseLoader):
    """YAML 1.2-like scalar handling for GitHub's 'on' and duplicate-key check."""

    def construct_mapping(self, node, deep=False):
        result = {}
        for key_node, value_node in node.value:
            key = self.construct_object(key_node, deep=deep)
            assert key not in result, f"Duplicate YAML key: {key}"
            result[key] = self.construct_object(value_node, deep=deep)
        return result


def read_workflow(path):
    return yaml.load(path.read_text(), Loader=StrictLoader)


def check_structure(workflow):
    assert workflow["on"] == {"push": {"branches": [REF.removeprefix("refs/heads/")]}, "workflow_dispatch": ""}
    assert workflow["permissions"] == {"contents": "read"}
    jobs = workflow["jobs"]
    assert set(jobs) == {"validate-ref", "deploy"}
    guard = jobs["validate-ref"]
    expression = guard["if"]
    for term in (
        f"github.repository == '{REPOSITORY}'",
        "github.ref_type == 'branch'",
        f"github.ref == '{REF}'",
        "github.event_name == 'workflow_dispatch'",
        "github.event_name == 'push'",
        "github.event.deleted == false",
    ):
        assert term in expression, f"Missing coarse guard term: {term}"
    assert "secrets." not in json.dumps(guard)
    assert "secrets." not in json.dumps(workflow.get("env", {}))
    assert len(guard["steps"]) == 1 and guard["steps"][0]["shell"] == "bash"
    assert "uses" not in guard["steps"][0]
    deploy = jobs["deploy"]
    assert deploy["needs"] == "validate-ref"
    assert "if" not in deploy  # normal successful dependency semantics, never always()
    assert "ORACLE_HOST" not in deploy.get("env", {})
    for step in deploy["steps"]:
        if "uses" in step:
            assert step["uses"] in PINS.values(), "Unpinned or unexpected action"
        if step.get("uses", "").startswith("actions/checkout@"):
            assert step["with"]["persist-credentials"] == "false"
        has_host_reference = "${ORACLE_HOST}" in step.get("run", "")
        has_host_env = "ORACLE_HOST" in step.get("env", {})
        assert has_host_reference == has_host_env, "Oracle host must be scoped to SSH-only steps"
    return guard["steps"][0]["run"]


def check_baseline(before, after):
    assert before["on"] == after["on"]
    assert before["permissions"] == after["permissions"]
    old_env = dict(before["env"])
    host = old_env.pop("ORACLE_HOST")
    assert old_env == after["env"]
    old = dict(before["jobs"]["deploy"])
    new = dict(after["jobs"]["deploy"])
    assert new.pop("needs") == "validate-ref"
    old_steps = old.pop("steps")
    new_steps = new.pop("steps")
    assert old == new, "Deploy job execution metadata changed"
    assert len(old_steps) == len(new_steps)
    for before_step, after_step in zip(old_steps, new_steps):
        expected = dict(before_step)
        if expected.get("uses") in PINS:
            old_action = expected["uses"]
            expected["uses"] = PINS[old_action]
            if old_action.startswith("actions/checkout@"):
                expected["with"] = {**expected.get("with", {}), "persist-credentials": "false"}
        if "${ORACLE_HOST}" in expected.get("run", ""):
            expected["env"] = {**expected.get("env", {}), "ORACLE_HOST": host}
        assert expected == after_step, f"Release step changed beyond allowed pin/secret scoping: {before_step.get('name', before_step.get('uses', 'run'))}"


def test_guard(script):
    good_payload = {"deleted": False, "ref": REF, "repository": {"full_name": REPOSITORY}}
    base_env = {"PATH": os.environ["PATH"], "GITHUB_REPOSITORY": REPOSITORY, "GITHUB_REF_TYPE": "branch", "GITHUB_REF": REF}
    cases = [
        ("allowed push", {"GITHUB_EVENT_NAME": "push"}, good_payload, True),
        ("allowed manual", {"GITHUB_EVENT_NAME": "workflow_dispatch"}, {}, True),
        ("manual candidate", {"GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_REF": "refs/heads/candidate/other"}, {}, False),
        ("case variant", {"GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_REF": REF.upper()}, {}, False),
        ("tag", {"GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_REF_TYPE": "tag", "GITHUB_REF": "refs/tags/" + REF.removeprefix("refs/heads/")}, {}, False),
        ("fork", {"GITHUB_EVENT_NAME": "push", "GITHUB_REPOSITORY": "fork/" + REPOSITORY.split("/")[1]}, good_payload, False),
        ("repo case variant", {"GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_REPOSITORY": REPOSITORY.upper()}, {}, False),
        ("PR", {"GITHUB_EVENT_NAME": "pull_request"}, good_payload, False),
        ("PR target", {"GITHUB_EVENT_NAME": "pull_request_target"}, good_payload, False),
        ("scheduled", {"GITHUB_EVENT_NAME": "schedule"}, good_payload, False),
        ("deleted push", {"GITHUB_EVENT_NAME": "push"}, {**good_payload, "deleted": True}, False),
        ("deleted missing", {"GITHUB_EVENT_NAME": "push"}, {k: v for k, v in good_payload.items() if k != "deleted"}, False),
        ("deleted string", {"GITHUB_EVENT_NAME": "push"}, {**good_payload, "deleted": "false"}, False),
        ("payload ref mismatch", {"GITHUB_EVENT_NAME": "push"}, {**good_payload, "ref": "refs/heads/other"}, False),
        ("payload repository mismatch", {"GITHUB_EVENT_NAME": "push"}, {**good_payload, "repository": {"full_name": "fork/other"}}, False),
        ("malformed payload", {"GITHUB_EVENT_NAME": "push"}, "{broken", False),
        ("missing event file", {"GITHUB_EVENT_NAME": "push", "GITHUB_EVENT_PATH": ""}, good_payload, False),
        ("missing ref", {"GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_REF": ""}, {}, False),
        ("missing event", {}, {}, False),
    ]
    with tempfile.TemporaryDirectory() as temp:
        event_file = Path(temp) / "event.json"
        for label, changes, payload, allowed in cases:
            event_file.write_text(payload if isinstance(payload, str) else json.dumps(payload))
            env = {**base_env, "GITHUB_EVENT_PATH": str(event_file), **changes}
            # Force nocasematch ON at startup to confirm the actual guard disables it.
            result = subprocess.run(["bash", "--noprofile", "--norc", "-O", "nocasematch", "-c", script], env=env, capture_output=True, timeout=5)
            assert (result.returncode == 0) == allowed, f"{label}: exit {result.returncode}"
    print(f"{REPOSITORY}: {len(cases)} offline exact-ref fixtures passed.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--baseline", type=Path, help="Optional exact original workflow to prove deployment step parity")
    args = parser.parse_args()
    path = Path(__file__).resolve().parent.parent / ".github/workflows/deploy-oracle.yml"
    workflow = read_workflow(path)
    script = check_structure(workflow)
    if args.baseline:
        check_baseline(read_workflow(args.baseline), workflow)
        print("Exact original trigger, release commands, conditions, timeout and concurrency parity verified.")
    test_guard(script)
