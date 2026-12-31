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


MEDIA = job("nightly-ytdlp-update", "update-media-tool-pr")


def run_step(step, live):
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory)
        (path / "live").write_text(json.dumps(live))
        (path / "out").touch()
        # Execute the workflow's actual shell with a local API response.
        mock = """
gh() {
  if [[ "$*" == "api --method GET repos/example/repo/pulls -f state=open -f base=main -f head=example:automation/media-tool-update --jq .[0] // empty" ]]; then
    cat live
  else
    echo "Unexpected API request" >&2
    return 1
  fi
}
"""
        result = subprocess.run(
            ["bash", "-c", mock + step["run"]], cwd=path, capture_output=True, text=True,
            env={"PATH": os.environ["PATH"], "GITHUB_REPOSITORY": REPO, "GITHUB_REPOSITORY_OWNER": "example",
                 "GITHUB_OUTPUT": "out"},
        )
        return result.returncode, (path / "out").read_text().strip()


class AutomationPolicy(unittest.TestCase):
    def test_staging_is_not_a_branch_any_workflow_uses(self):
        for file in (ROOT / "workflows").glob("*.yml"):
            workflow = yaml.safe_load(file.read_text())
            triggers = workflow[True] if isinstance(workflow[True], dict) else {}
            for name in ("push", "pull_request"):
                branches = (triggers.get(name) or {}).get("branches", ["main"])
                self.assertEqual(branches, ["main"], file.name)
            for text in ("refs/heads/staging", "ref: staging", "--base staging", "base=staging", "branch=staging"):
                self.assertNotIn(text, file.read_text(), file.name)

    def test_the_required_check_always_reports(self):
        workflow = yaml.safe_load((ROOT / "workflows/temporal-application-validation.yml").read_text())
        self.assertEqual(workflow[True], {"pull_request": None, "push": {"branches": ["main"]}, "workflow_dispatch": None})
        summary = workflow["jobs"]["durable-application"]
        self.assertEqual(summary["if"], "${{ always() }}")
        self.assertEqual(set(summary["needs"]), set(workflow["jobs"]) - {"durable-application"})
        step = summary["steps"][0]
        good = {"PLAN_RESULT": "success", "PLATFORM_RESULT": "success", "KITS_RESULT": "success", "MODE": "full",
                "GROUP_RESULT": "success", "GITHUB_RUN_ATTEMPT": "1", "PATH": os.environ["PATH"]}
        self.assertEqual(set(step["env"]) - set(good), {"RETRY_PLAN", "MISSING", "REFRESH"})
        def status(**changes):
            return subprocess.run(["bash", "-e", "-c", step["run"]], env={**good, **changes}, capture_output=True).returncode
        self.assertEqual(status(), 0)
        for name in ("PLAN_RESULT", "PLATFORM_RESULT", "KITS_RESULT", "GROUP_RESULT"):
            for result in ("failure", "cancelled", "skipped"):
                self.assertNotEqual(status(**{name: result}), 0, (name, result))

    def test_each_workflow_names_its_permissions(self):
        # The repository default may be read-only, so nothing can rely on it.
        for file in (ROOT / "workflows").glob("*.yml"):
            self.assertIn("permissions", yaml.safe_load(file.read_text()), file.name)

    def test_media_updates_start_their_own_checks(self):
        workflow = yaml.safe_load((ROOT / "workflows/nightly-ytdlp-update.yml").read_text())
        self.assertEqual(workflow["permissions"]["actions"], "write")
        self.assertIn('gh workflow run temporal-application-validation.yml --ref "$branch_name"', MEDIA["steps"][-1]["run"])

    def test_only_the_rolling_media_pr_is_eligible(self):
        step = next(step for step in MEDIA["steps"] if step.get("id") == "rolling")
        live = copy.deepcopy(BOT)
        live["user"] = {"login": "github-actions[bot]", "id": 41898282}
        live["head"]["ref"] = "automation/media-tool-update"
        self.assertEqual(run_step(step, live), (0, "number=42"))
        live["user"]["id"] = 1
        self.assertNotEqual(run_step(step, live)[0], 0)
        live["user"]["id"] = 41898282
        live["base"]["ref"] = "staging"
        self.assertNotEqual(run_step(step, live)[0], 0)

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
