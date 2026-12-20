import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from runner.__main__ import create_app


class LibraryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        mock_home = patch("runner.library.Path.home", return_value=self.root)
        mock_home.start()
        self.addCleanup(mock_home.stop)
        self.home = self.root / "data"
        self.first = self.root / "initial"
        self.robot(self.first)
        self.client = self.connect()

    def connect(self):
        app = create_app("http://testserver", "test", home=self.home)
        return TestClient(app, headers={"X-Runner-Key": "test"})

    def robot(self, path):
        path.mkdir(parents=True)
        (path / "robot.yaml").write_text("tasks: {Hello: {shell: python hello.py}}\n")
        return subprocess.CompletedProcess([], 0)

    def add(self, kind, source, ref=""):
        return self.client.post("/library/add", json=dict(kind=kind, source=str(source), ref=ref))

    def test_persistent_discovery_and_remove_without_deleting(self):
        self.add("local", self.first).raise_for_status()
        folder = self.root / "more robots"
        local = folder / "second"
        self.robot(local)
        self.assertEqual(len(self.add("local", folder).json()["robots"]), 2)
        self.assertEqual(len(self.add("local", local).json()["robots"]), 2)
        self.robot(folder / "third")
        self.assertEqual(len(self.client.post("/library").json()["robots"]), 3)
        self.client.post("/library/remove", params={"path": str(local)}).raise_for_status()
        self.assertTrue((local / "robot.yaml").exists())
        current = self.connect().get("/library").json()["robots"]
        self.assertEqual([r["name"] for r in current], ["initial", "third"])
        self.assertEqual(len(self.add("local", local).json()["robots"]), 3)

    def test_empty_start_refresh_and_restart_even_with_robot_folder(self):
        with patch.dict("os.environ", {"ROBOT_FOLDER": str(self.first)}), patch("runner.library.catalog") as scan:
            self.home = self.root / "fresh"
            self.client = client = self.connect()
            self.assertEqual(client.get("/library").json()["robots"], [])
            self.assertEqual(client.post("/library").json()["robots"], [])
            scan.assert_not_called()
        self.add("local", self.first).raise_for_status()
        self.client.post("/library/remove", params={"path": str(self.first)}).raise_for_status()
        self.assertEqual(self.connect().get("/library").json()["robots"], [])

    def test_upgrade_drops_only_old_default_and_allows_explicit_readd(self):
        default = self.root / "fetch-repos-bot"
        self.robot(default)
        local = {"kind": "local", "ref": ""}
        state = {"sources": {str(default): local, str(self.first): local}, "hidden": []}
        (self.home / "library.json").write_text(json.dumps(state))
        with patch("runner.library.HOME", self.root / "robot-runner"):
            client = self.connect()
            self.assertEqual([r["name"] for r in client.get("/library").json()["robots"]], ["initial"])
            self.assertTrue((default / "robot.yaml").exists())
            client.post("/library/remove", params={"path": str(self.first)}).raise_for_status()
            client.post("/library/add", json={"kind": "local", "source": str(default)}).raise_for_status()
            self.assertEqual(self.connect().get("/library").json()["robots"][0]["path"], str(default))

    def test_failed_add_is_not_saved(self):
        saved = (self.home / "library.json").read_bytes()
        for path in (self.root / "missing", self.home):
            self.assertEqual(self.add("local", path).status_code, 400)
        with patch("runner.library.run_import") as run:
            for source in ["https://secret@github.com/user/repo", "file:///tmp/project", "user/.."]:
                self.assertEqual(self.add("github", source).status_code, 400)
            self.assertEqual(self.add("github", "user/repo", "--help").status_code, 400)
            run.assert_not_called()
            run.return_value = subprocess.CompletedProcess([], 1)
            self.assertEqual(self.add("bundle", self.first / "robot.yaml").status_code, 400)
        self.assertEqual((self.home / "library.json").read_bytes(), saved)

    def test_rcc_pull_preserves_ref_and_reuses_checkout(self):
        def pull(args):
            self.assertEqual(args[1:3], ["pull", "--directory"])
            self.assertEqual(args[4], "https://github.com/user/repo/archive/feature/demo.zip")
            return self.robot(Path(args[3]))

        with patch("runner.library.run_import", side_effect=pull) as run:
            response = self.add("github", "https://github.com/user/repo.git", "feature/demo")
            saved = response.json()["robots"][-1]
            self.assertEqual(saved["name"], "repo")
            self.assertEqual(saved["ref"], "feature/demo")
            self.assertEqual(self.add("github", "user/repo", "feature/demo").json(), response.json())
            self.assertEqual(run.call_count, 1)
        self.assertEqual(self.connect().get("/library").json()["robots"][-1], saved)

    def test_git_fallback_keeps_branch_and_discards_partial_archive(self):
        def import_repo(args):
            if args[1] == "pull":
                self.robot(Path(args[3]) / "partial")
                return subprocess.CompletedProcess([], 1)
            self.assertEqual(args[:-1], ["git", "clone", "--depth=1", "--branch", "v2", "--",
                                         "https://github.com/user/repo.git"])
            return self.robot(Path(args[-1]))

        with patch("runner.library.run_import", side_effect=import_repo):
            robots = self.add("github", "user/repo", "v2").json()["robots"]
        self.assertEqual([r["name"] for r in robots], ["repo"])
        self.assertFalse(list(self.root.rglob("partial")))

    def test_upload_and_bundle_path_share_one_copy(self):
        def unpack(args):
            self.assertEqual(args[1:4], ["robot", "unpack", "--bundle"])
            self.assertEqual(Path(args[4]).read_bytes(), b"bundle")
            return self.robot(Path(args[6]))

        bundle = self.root / "another.py"
        bundle.write_bytes(b"bundle")
        with patch("runner.library.run_import", side_effect=unpack) as run:
            result = self.client.post("/library/bundle", params={"filename": "../../my robot.py"},
                                      content=b"bundle")
            self.assertEqual(result.json(), self.add("bundle", bundle).json())
            self.assertEqual(run.call_count, 1)
        robot = result.json()["robots"][-1]
        self.assertEqual(robot["kind"], "bundle")
        self.assertEqual(Path(robot["path"]), self.root / "robots" / "my-robot")
        self.assertFalse(Path(run.call_args.args[0][4]).exists())

    def test_destination_survives_restart_and_preserves_existing_checkout(self):
        folder = self.root / "projects with spaces"
        existing = folder / "demo"
        self.robot(existing)
        with patch("runner.library.pull", side_effect=lambda repo, ref, stage: self.make_project(stage)):
            result = self.client.post("/library/add", json=dict(
                kind="github", source="owner/demo", destination=str(folder)))
            saved = Path(result.json()["robots"][-1]["path"])
            self.assertNotEqual(saved, existing)
            self.assertTrue((existing / "robot.yaml").exists())
            self.assertEqual(saved.parent, folder)
            self.client = self.connect()
            self.assertEqual(self.client.get("/library").json()["destination"], str(folder))
            other = self.add("github", "owner/other").json()["robots"][-1]
            self.assertEqual(Path(other["path"]), folder / "other")

    def make_project(self, stage):
        project = stage / "checkout"
        self.robot(project)
        return project

    def test_mutations_need_session_key(self):
        self.client.headers.clear()
        for route in ["add", "remove", "bundle"]:
            self.assertEqual(self.client.post("/library/" + route).status_code, 403)
