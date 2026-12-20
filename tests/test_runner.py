import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from runner.reports import Reports
from unittest.mock import Mock, patch

from fastapi.testclient import TestClient

from runner import HOME, Session, catalog
from runner.__main__ import create_app
from runner.console import Console, LIMIT, MAX_LINE


class RunnerTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.robot = self.root / "another robot"
        self.robot.mkdir()
        (self.robot / "robot.yaml").write_text(
            "artifactsDir: my output\n"
            "tasks:\n  Run Task:\n    shell: python run.py\n"
            "devTasks:\n  Check:\n    shell: python test.py\n"
        )
        self.item = catalog(self.root)["robots"][0]

    def test_discovery_is_shallow_and_skips_invalid_manifests(self):
        (self.root / "robot.yaml").write_text("tasks: [broken")
        (self.root / "link").symlink_to(self.robot)
        (self.robot / "run.py").write_text("raise RuntimeError('must not import')")
        library = catalog(self.root)
        other, = library["robots"]
        self.assertEqual(library["skipped"], [self.root.name])
        self.assertEqual(catalog(HOME)["robots"], [])
        self.assertFalse(other["workitems"])
        self.assertEqual(other["tasks"], ["Run Task"])
        self.assertEqual(other["devTasks"], ["Check"])
        self.assertEqual(catalog(self.robot)["robots"][0], other)

    def test_run_in_target_directory_and_report_failure(self):
        session = Session()
        with patch("runner.subprocess.Popen") as popen:
            popen.return_value.stdout = io.BytesIO()
            popen.return_value.poll.return_value = None
            state = session.start(self.item, "devTasks", "Check")
            self.assertTrue(state["active"])
            self.assertEqual(state["task"], "Check")
            self.assertNotIn("steps", state)
            with self.assertRaises(ValueError):
                session.start(self.item, "tasks", "Run Task")
            popen.assert_called_once()
            self.assertEqual(popen.call_args.args[0][1:],
                             ["run", "-s", "robot-runner-target", "-r", str(self.robot / "robot.yaml"), "--dev", "-t", "Check", "--silent"])
            self.assertEqual(popen.call_args.kwargs["cwd"], self.robot)
            output = self.robot / "my output"
            output.mkdir()
            self.assertIsNone(session.status()["output"])
            popen.return_value.poll.return_value = 10
            self.assertEqual(session.status()["output"], str(output))
            self.assertEqual(session.status()["code"], 10)
            self.assertFalse(session.status()["active"])

    def test_stop_reaps_a_local_job(self):
        session = Session()
        proc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(20)"],
                                stdout=subprocess.PIPE, start_new_session=True)
        self.addCleanup(proc.wait)
        self.addCleanup(proc.kill)
        with patch("runner.launch", return_value=proc):
            session.start(self.item, "tasks", "Run Task")
        with self.assertRaises(ValueError):
            session.stop("stale-run")
        self.assertTrue(session.status()["active"])
        session.stop(session.status()["run"])
        self.assertFalse(session.status()["active"])
        self.assertTrue(session.status()["stopped"])

    def test_only_selected_tasks_can_be_started(self):
        app = create_app("http://testserver", "test", home=self.root / "data")
        with TestClient(app) as client, patch("runner.subprocess.Popen") as popen:
            self.assertEqual(client.get("/library").status_code, 403)
            client.headers["X-Runner-Key"] = "test"
            client.post("/library/add", json={"kind": "local", "source": str(self.robot)}).raise_for_status()
            self.assertEqual(client.get("/library").status_code, 200)
            self.assertEqual(client.get("/library", headers={"Origin": "https://example.org"}).status_code, 403)
            self.assertEqual(client.get("/library", headers={"Host": "example.org"}).status_code, 403)
            for path, task in ((self.robot, "Check"), (self.root, "Run Task"), (HOME, "Runner")):
                response = client.post("/start", json={"path": str(path), "group": "tasks", "task": task})
                self.assertEqual(response.status_code, 400)
            popen.assert_not_called()

    def test_console_limits_and_filters_before_retaining(self):
        with patch.dict("os.environ", {"GITHUB_TOKEN": "synthetic-value"}):
            console = Console()
        console.pipe(io.BytesIO(b"\x1b[34mtest synthetic-value\x1b[0m\npassword=hunter2\n"
                                + b"x" * (MAX_LINE + 20) + b"tail\nlast"))
        self.assertEqual([row[-1] for row in console.after(0)],
                         ["test [REDACTED]", "[REDACTED]", "[long line omitted]", "last"])
        for i in range(LIMIT + 1):
            console.write("rcc", str(i).encode())
        self.assertEqual(len(console.after(0)), LIMIT)
        self.assertEqual(console.after(LIMIT + 4)[0][-1], str(LIMIT))

    def test_stream_authorization_and_resume(self):
        app = create_app("http://testserver", "test", home=self.root / "data")
        with TestClient(app) as client:
            self.assertEqual(client.get("/stream").status_code, 403)
            client.headers["X-Runner-Key"] = "test"
            client.post("/library/add", json={"kind": "local", "source": str(self.robot)}).raise_for_status()
            self.assertEqual(client.get("/stream").status_code, 204)
            with patch("runner.launch") as launch:
                launch.return_value.stdout = io.BytesIO(b"first\nsecond\n")
                launch.return_value.poll.return_value = 0
                res = client.post("/start", json={"path": str(self.robot), "task": "Run Task", "group": "tasks"})
                self.assertEqual(res.status_code, 200)
                packets = [json.loads(p) for p in client.get("/stream").text.splitlines()]
                self.assertTrue(packets[-1]["final"])
                run = packets[-1]["run"]
                final = client.get("/stream", params={"run": run, "after": 1}).json()
                self.assertEqual([line[-1] for line in final["lines"]], ["second"])
                self.assertEqual(len(client.get("/stream?run=old&after=999").json()["lines"]), 2)

    def test_activity_is_bounded_private_and_keeps_previous_masked_output(self):
        app = create_app("http://testserver", "test", home=self.root / "data")
        with TestClient(app) as client, patch("runner.launch") as launch:
            self.assertEqual(client.get("/runs").status_code, 403)
            self.assertEqual(client.get("/runs/id").status_code, 403)
            client.headers["X-Runner-Key"] = "test"
            self.assertEqual(client.get("/runs").json(), [])
            client.post("/library/add", json={"kind": "local", "source": str(self.robot)}).raise_for_status()
            ids = []
            for i in range(21):
                launch.return_value = Mock()
                launch.return_value.stdout = io.BytesIO(f"attempt {i}\npassword=hidden\n".encode())
                launch.return_value.poll.return_value = i % 2
                reply = client.post("/start", json={"path": str(self.robot), "task": "Run Task", "group": "tasks"})
                ids.append(reply.json()["run"])
                client.get("/stream").raise_for_status()
            runs = client.get("/runs").json()
            self.assertEqual([r["run"] for r in runs], ids[:0:-1])
            self.assertEqual(runs[1]["code"], 1)
            self.assertEqual(runs[1]["robot"], self.robot.name)
            self.assertEqual(runs[1]["task"], "Run Task")
            self.assertEqual(client.get("/runs/" + ids[1] + "/detail").json()["state"]["task"], "Run Task")
            self.assertGreaterEqual(runs[1]["finished"], runs[1]["started"])
            self.assertEqual(client.get("/runs/" + ids[0]).status_code, 404)
            lines = client.get("/runs/" + ids[1]).json()
            self.assertEqual([line[-1] for line in lines], ["attempt 1", "[REDACTED]"])

    def test_pipeline_reads_only_new_bytes_and_masks_split_values(self):
        finished = Mock(side_effect=[False, True])
        worker = self.root / "logs/console/worker-1.log"
        worker.parent.mkdir(parents=True)
        worker.write_text("processing\npassword=arti")
        console = Console()

        def finish(_):
            self.assertEqual([row[-1] for row in console.after(0)], ["processing"])
            with worker.open("a") as output:
                output.write("ficial\narchived")


        with patch("runner.console.time.sleep", finish):
            console.reports = Reports({"path": str(self.root)}, self.root)
            console.pipeline(finished)
        self.assertEqual([row[2:] for row in console.after(0)],
                         [("worker-1", "processing"),
                          ("worker-1", "[REDACTED]"), ("worker-1", "archived")])
