import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from runner import Session
from runner.archives import Pipeline


class CapsuleTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.robot = dict(path=str(self.root), guided=True, tasks=["JATT"])
        self.run = Pipeline(self.root)
        self.run.run_dir = self.root / "run"

    def start(self, jatt=True):
        with patch.dict("os.environ", {"RCC": "rcc", "FRB_ORG": "stale", "FRB_INPUT_FILE": "stale"}), \
                patch("runner.archives.subprocess.Popen") as launch, patch("runner.archives.threading.Thread"):
            self.run.start("fixture", 3, jatt=jatt)
        return launch.call_args

    def finish(self, code, haul=None, *, archive=False):
        final = self.run.run_dir / "final"
        final.mkdir()
        report = dict(complete=True, success=True, verdict="success", counts={"succeeded": 2})
        if archive:
            (final / "all-repos.zip").touch()
        if haul:
            report["jatt"] = {"haul": haul}
        (final / "report.json").write_text(json.dumps(report))
        self.run.proc.wait.return_value = code
        self.run._wait()
        session = Session()
        session.pipeline = self.run
        return session.status()

    def test_jatt_owns_one_pipeline_and_receives_the_form_values(self):
        call = self.start()
        self.assertEqual(call.args[0], ["rcc", "run", "-s", "robot-runner-target", "-t", "JATT", "--silent"])
        env = call.kwargs["env"]
        self.assertEqual(env["FRB_ORG"], "fixture")
        self.assertEqual(env["FRB_MAX_WORKERS"], "3")
        self.assertEqual(env["FRB_RUN_ID"], self.run.run_id)
        self.assertNotIn("FRB_INPUT_FILE", env)
        self.run.observe("pipeline", f"==> [{self.run.run_id}] done rc=0")
        self.assertEqual(self.run.snapshot()["stage"], "jatt")
        haul = self.run.run_dir / "test.haul.tar.zst"
        haul.touch()
        state = self.finish(0, haul.name)
        self.assertEqual(state["capsule"], str(haul))
        self.assertFalse(state["failed"])

    def test_plain_pipeline_does_not_require_a_capsule(self):
        call = self.start(jatt=False)
        self.assertEqual(call.args[0], ["bash", "scripts/run_pipeline.sh"])
        state = self.finish(0)
        self.assertFalse(state["failed"])
        self.assertIsNone(state["zip"])

    def test_pack_failure_preserves_archive_counts(self):
        self.start()
        state = self.finish(1, archive=True)
        self.assertEqual(state["zip"], str(self.run.run_dir / "final/all-repos.zip"))
        self.assertTrue(state["failed"])
        self.assertTrue(state["jatt_error"])
        self.assertEqual(state["counts"]["succeeded"], 2)

    def test_missing_capsule_cannot_show_success(self):
        self.start()
        self.assertTrue(self.finish(0, "missing.haul.tar.zst")["jatt_error"])

    def test_stop_in_packaging_preserves_the_verified_report(self):
        self.start()
        self.run.cancelled = True
        with patch("runner.archives.subprocess.run") as reporter:
            state = self.finish(-15)
        reporter.assert_not_called()
        self.assertTrue(state["stopped"])
        self.assertFalse(state["failed"])
        self.assertFalse(state["jatt_error"])
        self.assertIsNone(state["capsule"])

    def test_worker_history_is_bounded_and_sorted(self):
        self.run.observe("worker-10", "queue drained")
        for index in range(30):
            self.run.observe("worker-2", f"[worker-2] org/r{index} - archived (abc)")
        self.run.observe("worker-2", "[worker-2] org/next - processing")
        current, other = self.run.snapshot()["workers"]
        self.assertEqual(other["worker"], "worker-10")
        self.assertEqual(current["repo"], "org/next")
        self.assertEqual(current["done"], 30)
        self.assertEqual(len(current["recent"]), 24)
        self.assertEqual(current["last"], "org/r29")

    def test_no_direct_jatt_or_unsupported_capsule_request(self):
        with self.assertRaisesRegex(ValueError, "Create JATT capsule"):
            Session().start(self.robot, "tasks", "JATT")
        self.robot["tasks"] = []
        with self.assertRaisesRegex(ValueError, "JATT support"):
            Session().start(self.robot, "pipeline", org="fixture", jatt=True)

    def test_timing_ignores_repeated_stage_messages_and_stops_at_exit(self):
        with patch("runner.archives.time.monotonic", side_effect=[10, 13, 18]):
            for line in ("producer", "producer failed rc=1", "consumers skipped pending=0", "reporter"):
                self.run.observe("pipeline", "==> [fixture] " + line)
        self.run.finished_at = 20
        self.run.finished = True
        snapshot = self.run.snapshot()
        self.assertEqual(snapshot["durations"], {"producer": 3, "consumers": 5, "reporter": 2})
        self.assertEqual(snapshot["stage_results"], {"producer": "failed", "consumers": "skipped"})

    def test_capsule_path_must_belong_to_run(self):
        self.start()
        (self.root / "other.haul.tar.zst").touch()
        state = self.finish(0, "../other.haul.tar.zst")
        self.assertTrue(state["jatt_error"])
        self.assertIsNone(state["capsule"])
