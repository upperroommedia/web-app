"""Offline policy tests. Run with python3 scripts/test-automation-policy.py (PyYAML, jq)."""
import copy
import json
import os
import runpy
from pathlib import Path
import subprocess
import tempfile
import unittest

import yaml


ROOT = Path(__file__).resolve().parents[1] / ".github"
REPO = "example/repo"
BOT = {
    "number": 42,
    "state": "open",
    "user": {"id": 49699333, "login": "dependabot[bot]", "type": "Bot"},
    "head": {"ref": "dependabot/npm_and_yarn/deps", "sha": "a" * 40, "repo": {"full_name": REPO}},
    "base": {"ref": "main", "repo": {"full_name": REPO}},
}


def job(file, name):
    return yaml.safe_load((ROOT / "workflows" / (file + ".yml")).read_text())["jobs"][name]


ROUTE = job("route-dependabot", "route")
GATE = job("main-from-staging", "enforce-staging-source")
MEDIA = job("nightly-ytdlp-update", "update-media-tool-pr")


def run_step(step, event, live, run_fields=None):
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory)
        run = {"event": "pull_request", "path": ".github/workflows/main-from-staging.yml",
               "head_repository": event["head"]["repo"], "head_branch": event["head"]["ref"],
               "head_sha": event["head"]["sha"], **(run_fields or {})}
        (path / "event").write_text(json.dumps({"pull_request": event, "workflow_run": run}))
        (path / "live").write_text(json.dumps(live))
        (path / "out").touch()
        # Execute the workflow's actual shell with local API responses. Reject
        # any write except a base edit on the expected PR.
        mock = """
gh() {
  if [[ "$*" == "api --method GET repos/example/repo/pulls -f state=open -f base=main -f head=example:dependabot/npm_and_yarn/deps" ]]; then
    jq '[.]' live
  elif [[ "$*" == "api repos/example/repo/pulls/42" || "$*" == "api --method GET "* ]]; then
    cat live
  elif [[ "$*" == "api --method PATCH repos/example/repo/pulls/42 -f base=staging" ]]; then
    echo retarget >> out
    jq '.base.ref = "staging"' live
  else
    echo "Unexpected API request" >&2
    return 1
  fi
}
sleep() { exit 2; }
"""
        result = subprocess.run(
            ["bash", "-c", mock + step["run"]], cwd=path, capture_output=True, text=True,
            env={"PATH": os.environ["PATH"], "GITHUB_REPOSITORY": REPO, "GITHUB_REPOSITORY_OWNER": "example",
                 "GITHUB_EVENT_PATH": "event", "GITHUB_OUTPUT": "out"},
        )
        return result.returncode, (path / "out").read_text().strip()


class AutomationPolicy(unittest.TestCase):
    def test_release_only_from_our_staging(self):
        pr = copy.deepcopy(BOT)
        pr["user"] = {"id": 1, "login": "author", "type": "User"}
        for branch, repository, expected in [("staging", REPO, 0), ("feature", REPO, 1),
                                              ("staging", "fork/repo", 1), (BOT["head"]["ref"], REPO, 1)]:
            pr["head"].update(ref=branch, repo={"full_name": repository})
            self.assertEqual(run_step(GATE["steps"][0], pr, pr), (expected, ""))

    def test_router_starts_from_trusted_default_branch_and_rejects_unrelated_runs(self):
        workflow = yaml.safe_load((ROOT / "workflows/route-dependabot.yml").read_text())
        self.assertEqual(workflow[True], {"workflow_run": {"workflows": ["main-from-staging"], "types": ["requested"]}})
        self.assertEqual(workflow["permissions"], {})
        for override in [{"event": "push"}, {"path": ".github/workflows/fake.yml"},
                         {"head_repository": {"full_name": "fork/repo"}}, {"head_branch": "staging"},
                         {"head_sha": "bad"}, {"head_sha": "b" * 40}]:
            self.assertEqual(run_step(ROUTE["steps"][0], BOT, BOT, override), (0, ""), override)

    def test_verified_update_must_actually_leave_main(self):
        self.assertEqual(ROUTE["permissions"], {"pull-requests": "write"})
        self.assertEqual(len(ROUTE["steps"]), 1)
        self.assertNotIn("uses", ROUTE["steps"][0])
        self.assertEqual(run_step(ROUTE["steps"][0], BOT, BOT), (0, "retarget"))
        self.assertNotEqual(run_step(GATE["steps"][0], BOT, BOT)[0], 0)
        staged = copy.deepcopy(BOT)
        staged["base"]["ref"] = "staging"
        self.assertEqual(run_step(ROUTE["steps"][0], BOT, staged), (0, ""))
        self.assertEqual(run_step(GATE["steps"][0], BOT, staged), (0, "staged_head=" + BOT["head"]["sha"]))
        staged["head"]["sha"] = "b" * 40
        self.assertNotEqual(run_step(GATE["steps"][0], BOT, staged)[0], 0)

    def test_router_refuses_lookalikes_and_stale_events(self):
        for field, value in [("user.id", 0), ("user.type", "User"), ("user.login", "fake"),
                             ("head.repo.full_name", "fork/repo"), ("head.sha", "b" * 40),
                             ("head.ref", "staging"), ("base.ref", "other"), ("state", "closed")]:
            live = copy.deepcopy(BOT)
            *keys, leaf = field.split(".")
            obj = live
            for key in keys:
                obj = obj[key]
            obj[leaf] = value
            self.assertEqual(run_step(ROUTE["steps"][0], BOT, live), (0, ""), field)

    def test_only_the_rolling_media_pr_is_eligible(self):
        step = next(step for step in MEDIA["steps"] if step.get("id") == "rolling")
        live = copy.deepcopy(BOT)
        live["user"] = {"login": "github-actions[bot]", "id": 41898282}
        live["head"]["ref"] = "automation/media-tool-update"
        live["base"]["ref"] = "staging"
        self.assertEqual(run_step(step, live, live), (0, "number=42"))
        live["user"]["id"] = 1
        self.assertNotEqual(run_step(step, live, live)[0], 0)

    def test_media_updates_keep_the_wheel_lock_and_strict_runtime_checks_together(self):
        helpers = runpy.run_path(str(ROOT.parent / "scripts" / "update-media-runtime-lock.py"))
        verify, replace = helpers["verify_lock"], helpers["replace_exact"]
        verify("yt-dlp==2027.1.3 ", {"yt-dlp": "2027.01.03"})
        for invalid in ["", "yt-dlp==2026.11.23 ", "yt-dlp==2027.1.3 \nyt-dlp==2027.1.3 "]:
            with self.assertRaises(ValueError):
                verify(invalid, {"yt-dlp": "2027.01.03"})
        with self.assertRaises(ValueError):
            replace("stale", "old", "new", 1)
        bump = next(s["run"] for s in MEDIA["steps"] if s["name"] == "Bump pinned media runtime versions")
        self.assertIn("python3 scripts/update-media-runtime-lock.py", bump)
        commit = MEDIA["steps"][-1]["run"]
        for name in ["apps/process-audio/yt-dlp.lock", "renderer.py", "inspect-renderer.cjs"]:
            self.assertIn(name, commit)

    def test_current_media_does_not_trigger_another_update(self):
        resolve = next(s["run"] for s in MEDIA["steps"] if s.get("id") == "version-check")
        check = resolve[resolve.index("pot_provider_refs_current="):resolve.index("latest_playwright_version=")]
        with tempfile.TemporaryDirectory() as directory:
            audio = Path(directory) / "apps" / "process-audio"
            audio.mkdir(parents=True)
            (audio / "compose.dev.yaml").write_text("image: current")
            test = audio / "compose.youtube-test.yaml"
            test.write_text("image: ${PROCESS_AUDIO_BGUTIL_IMAGE:?PROCESS_AUDIO_BGUTIL_IMAGE must come from media-runtime-versions.env}")
            def probe(image):
                return subprocess.run(["bash", "-ec", check + 'echo "$pot_provider_refs_current"'],
                                      cwd=directory, text=True, capture_output=True,
                                      env={"PATH": os.environ["PATH"], "expected_pot_provider_image": image})
            self.assertEqual(probe("current").stdout.strip(), "true")
            self.assertEqual(probe("new").stdout.strip(), "false")
            test.write_text("image: current")
            self.assertNotEqual(probe("current").returncode, 0)

    def test_security_updates_cover_all_locks(self):
        config, = yaml.safe_load((ROOT / "dependabot.yml").read_text())["updates"]
        self.assertNotIn("target-branch", config)
        self.assertEqual(config["open-pull-requests-limit"], 0)
        self.assertEqual(config["groups"]["npm-security"]["applies-to"], "security-updates")
        self.assertEqual(set(config["directories"]), {"/", "/function-kits/firestore-algolia-search",
                         "/function-kits/firestore-send-email", "/function-kits/image-processing-api/source"})


if __name__ == "__main__":
    unittest.main()
