import base64
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("newest_key", Path(__file__).with_name("newest-key.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def key(expires, name="k"):
    body = base64.urlsafe_b64encode(json.dumps({"exp": expires, "key_id": name}).encode()).rstrip(b"=").decode()
    return "h." + body + ".s"


class NewestKey(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "key"
        self.path.write_text(key(1000))
        self.path.chmod(0o600)

    def test_a_longer_key_replaces_this_one_and_stays_private(self):
        self.assertEqual(module.update(self.path, lambda: key(5000), 100), ("replaced", 4900))
        self.assertEqual(self.path.read_text(), key(5000))
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
        self.assertEqual([p.name for p in self.path.parent.iterdir()], ["key"])

    def test_the_same_key_changes_nothing(self):
        before = self.path.stat().st_mtime_ns
        self.assertEqual(module.update(self.path, lambda: key(1000), 100), ("current", 900))
        self.assertEqual(self.path.stat().st_mtime_ns, before)

    def test_a_failure_or_an_ended_key_keeps_this_one(self):
        def offline():
            raise OSError("no network")

        for fetch in (offline, lambda: key(90), lambda: "not a key", lambda: ""):
            self.assertEqual(module.update(self.path, fetch, 100), ("kept", 900))
            self.assertEqual(self.path.read_text(), key(1000))

    def test_a_key_that_ends_sooner_is_taken_so_a_bad_one_can_be_undone(self):
        self.assertEqual(module.update(self.path, lambda: key(900, "good"), 100), ("replaced", 800))
        self.assertEqual(self.path.read_text(), key(900, "good"))

    def test_a_damaged_or_missing_key_is_repaired(self):
        def offline():
            raise OSError("no network")

        for damage in (lambda: self.path.write_text(""), lambda: self.path.write_text("h.x.s"),
                       lambda: self.path.write_bytes(b"\xff\xfe"), self.path.unlink):
            damage()
            self.assertEqual(module.update(self.path, offline, 100), ("kept", 0))
            self.assertEqual(module.update(self.path, lambda: key(5000), 100), ("replaced", 4900))
            self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)


if __name__ == "__main__":
    unittest.main()
