import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from actions.robot_utils import ProgressTracker
from fastapi.testclient import TestClient

from runner import Session, catalog
from runner.__main__ import create_app
from runner.workflow import Workflow
from runner.live import PORT


class DiscoveryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "invoice-processing"
        self.root.mkdir()

    def write(self, relative, text):
        dest = self.root / relative
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(text)

    def robot(self):
        return catalog(self.root)["robots"][0]

    def fixture(self):
        self.write("robot.yaml", """
tasks:
  Collect: {shell: python -m robocorp.tasks run tasks.py -t gather}
  Apply: {command: [python, -m, robocorp.tasks, run, tasks.py, -t, reconcile]}
  Bundle: {shell: python -m billing.pack}
  JATT: {shell: python plain.py}
devTasks:
  Check: {shell: python checks.py}
""")
        self.write("tasks.py", """
from actions import workitems as wi
raise RuntimeError("discovery must never import project modules")
def gather():
    wi.outputs.create({})
def helper():
    return wi.inputs
def reconcile():
    for item in helper():
        print(item)
""")
        self.write("billing/pack.py", """
import subprocess
subprocess.run(["bash", "scripts/run_all.sh"])
""")
        self.write("scripts/run_all.sh", """#!/bin/bash
# BILL_ORG=<organization>
export BILL_RUN_ID="${BILL_RUN_ID:-new}"
export BILL_STATE_DIR="${BILL_STATE_DIR:-$ROOT/.bills}"
RUN_DIR="$BILL_STATE_DIR/runs/$BILL_RUN_ID"
MAX_WORKERS="${BILL_MAX_WORKERS:-2}"
stage_call() {
  "$RCC" run -t "$1"
}
stage_call Collect
BILL_WORKER_ID="worker-1" stage_call Apply &
wait
""")
        return self.robot()

    def test_no_special_names_and_no_implicit_pipeline_from_task_order(self):
        self.write("robot.yaml", "tasks: {Producer: {}, Consumer: {}, Reporter: {}, JATT: {}, AssistantOrg: {}}")
        self.write("scripts/run_pipeline.sh", "# no tasks")
        self.write("fetchbot/launch.py", "raise RuntimeError")
        robot = self.robot()
        self.assertFalse(robot["workitems"])
        self.assertTrue(all(c["kind"] == "Command" and not c.get("steps") for c in robot["choices"]))
        with self.assertRaises(ValueError):
            Session().start(robot, "workflows", "scripts/run_pipeline.sh")

    def test_mixed_tasks_work_items_and_wrapper(self):
        robot = self.fixture()
        gather, reconcile, wrapper, plain, dev, workflow = robot["choices"]
        self.assertEqual(gather["kind"], "Robocorp task")
        self.assertIn("Writes", gather["usage"])
        self.assertNotIn("Reads", gather["usage"])
        self.assertIn("Reads", reconcile["usage"])
        self.assertNotIn("Writes", reconcile["usage"])
        self.assertEqual(wrapper["steps"], workflow["steps"])
        self.assertEqual([s["task"] for s in wrapper["steps"]], ["Collect", "Apply"])
        self.assertTrue(wrapper["steps"][1]["parallel"])
        self.assertEqual(workflow["fields"], ["BILL_MAX_WORKERS", "BILL_ORG", "BILL_RUN_ID"])
        self.assertNotIn("scope", plain)
        self.assertEqual(dev["group"], "devTasks")

    def test_classic_sdk_framework_and_no_disclosure_of_env_values(self):
        self.write("robot.yaml", """
tasks:
  Review: {robotTaskName: Inspect}
  Audit: {shell: python main.py}
  Simple: {shell: python -m robocorp.tasks run script.py}
""")
        self.write("main.py", "from robocorp.workitems import inputs\nprint(inputs.current)")
        self.write("tasks.robot", "*** Settings ***\nLibrary  RPA.Robocorp.WorkItems\n*** Tasks ***\nInspect\n    Get Work Item Variable  name")
        self.write("devdata/env-input.json", json.dumps({"RC_WORKITEM_INPUT_PATH": "private-value"}))
        self.write("devdata/env-other.json", '{"PASSWORD":"private-value"}')
        robot = self.robot()
        framework, classic, simple = robot["choices"]
        self.assertEqual(framework["kind"], "Robot Framework")
        self.assertIn("Reads", framework["usage"])
        self.assertIn("Reads", classic["usage"])
        self.assertFalse(simple["usage"])
        self.assertEqual(robot["environments"], ["devdata/env-input.json"])
        self.assertNotIn("private-value", json.dumps(robot))

    def test_dependency_alone_never_invents_a_queue_or_execution_plan(self):
        self.write("robot.yaml", "tasks: {One: {}, Two: {}}")
        self.write("conda.yaml", "dependencies:\n  - pip:\n      - robocorp-workitems==1.0.0")
        robot = self.robot()
        self.assertEqual(robot["workitems"], "Work-item SDK")
        self.assertTrue(all(not c["usage"] and not c.get("steps") for c in robot["choices"]))

    def test_script_scope_is_checked_and_does_not_follow_links(self):
        self.fixture()
        self.write("../outside.py", "from robocorp import workitems\nprint(workitems.inputs)")
        (self.root / "plain.py").symlink_to(self.root.parent / "outside.py")
        self.write("../outside.sh", "rcc run -t Collect\nrcc run -t Apply")
        (self.root / "run_extra.sh").symlink_to(self.root.parent / "outside.sh")
        robot = self.robot()
        self.assertFalse(robot["choices"][3]["usage"])
        self.assertEqual(sum(c["group"] == "workflows" for c in robot["choices"]), 1)

    def test_launch_any_declared_task_with_no_special_case_and_optional_environment(self):
        self.fixture()
        self.write("devdata/env-test.json", '{"RC_WORKITEM_ADAPTER":"FileAdapter"}')
        robot = self.robot()
        with patch("runner.subprocess.Popen") as popen:
            popen.side_effect = lambda *args, **kw: Mock(stdout=io.BytesIO(), poll=lambda: 0)
            for choice in robot["choices"][:-1]:
                Session().start(robot, choice["group"], choice["task"], environment="devdata/env-test.json")
                args = popen.call_args.args[0]
                self.assertEqual(args[args.index("-t")+1], choice["task"])
                self.assertEqual("--dev" in args, choice["group"] == "devTasks")
                self.assertEqual(args[args.index("-e")+1], str(self.root / "devdata/env-test.json"))

    def test_project_owned_script_and_explicit_run_reuse(self):
        robot = self.fixture()
        session = Session()
        with patch("runner.subprocess.Popen") as popen:
            popen.side_effect = lambda *args, **kw: Mock(stdout=io.BytesIO(), poll=lambda: 0)
            session.start(robot, "workflows", "scripts/run_all.sh", inputs={"BILL_ORG": "demo", "BILL_MAX_WORKERS": "2"})
            self.assertEqual(popen.call_args.args[0], ["bash", "--", "scripts/run_all.sh"])
            env = popen.call_args.kwargs["env"]
            self.assertEqual(env["BILL_ORG"], "demo")
            self.assertNotIn("BILL_RUN_ID", env)
            session.start(robot, "tasks", "Bundle", inputs={"BILL_RUN_ID": "requested"})
            self.assertEqual(popen.call_args.kwargs["env"]["BILL_RUN_ID"], "requested")
            session.start(robot, "tasks", "Collect")
            self.assertNotIn("BILL_RUN_ID", popen.call_args.kwargs["env"])

    def test_browser_cannot_inject_commands_env_paths_or_parameters(self):
        robot = self.fixture()
        with patch("runner.subprocess.Popen") as popen:
            for kw in (dict(inputs={"BILL_MAX_WORKERS": "17"}), dict(inputs={"PATH": "bad"}),
                       dict(environment="../env.json"), dict(inputs={"BILL_RUN_ID": "../other"})):
                with self.assertRaises(ValueError):
                    Session().start(robot, "tasks", "Bundle", **kw)
            with self.assertRaises(ValueError):
                Session().start(robot, "workflows", "../other.sh")
            popen.assert_not_called()

    def test_native_launcher_exit_and_retained_worker_results(self):
        self.fixture()
        self.write("scripts/run_all.sh", """#!/bin/bash
export BILL_RUN_ID="${BILL_RUN_ID:-new}"
export BILL_STATE_DIR="${BILL_STATE_DIR:-$PWD/.bills}"
RUN_DIR="$BILL_STATE_DIR/runs/$BILL_RUN_ID"
rcc() { echo "==> [$BILL_RUN_ID] $3"; }
rcc run -t Collect
rcc run -t Apply &
wait
mkdir -p "$RUN_DIR/logs/console" "$RUN_DIR/final"
echo 'invoice-1 - completed' > "$RUN_DIR/logs/console/worker-2.log"
echo result > "$RUN_DIR/final/bundle.tar.zst"
exit 3
""")
        app = create_app("http://testserver", "fixture", home=self.root.parent / "data")
        with TestClient(app) as client:
            client.headers["X-Runner-Key"] = "fixture"
            client.post("/library/add", json={"kind": "local", "source": str(self.root)}).raise_for_status()
            reply = client.post("/start", json={"path": str(self.root), "group":"workflows", "task":"scripts/run_all.sh"})
            reply.raise_for_status()
            packet = json.loads(client.get("/stream").text.splitlines()[-1])
            self.assertEqual(packet["state"]["code"], 3)
            self.assertEqual(packet["state"]["workers"][0]["last"], "invoice-1")
            self.assertEqual(packet["state"]["artifacts"], 2)
            self.assertTrue(packet["final"])

    def test_worker_history_and_timing(self):
        flow = Workflow(self.fixture()["choices"][-1])
        with patch("runner.workflow.time.monotonic", side_effect=[10, 13, 18]):
            for line in ("collect", "collect failed", "apply skipped pending=0"):
                flow.observe("pipeline", "==> [fixture] " + line)
            flow.finish(None)
        for i in range(30):
            flow.observe("worker-2", f"order-{i} - completed")
        flow.observe("worker-10", "order-30 - processing")
        snap = flow.snapshot()
        self.assertEqual(snap["durations"], {"collect": 3, "apply": 5})
        self.assertEqual(snap["stage_results"], {"collect": "failed", "apply": "skipped"})
        first, second = snap["workers"]
        self.assertEqual(len(first["recent"]), 24)
        self.assertEqual(second["item"], "order-30")

    def test_only_observed_stages_are_in_the_run(self):
        choice = self.fixture()["choices"][-1]
        flow = Workflow(choice)
        self.assertNotIn("stage", flow.snapshot())
        flow.observe("pipeline", "==> [run] validate invoices pending=3")
        self.assertEqual([step["task"] for step in flow.snapshot()["steps"]], ["validate invoices"])

    def test_sdk_tracker_and_optional_queue_counters_only(self):
        flow = Workflow({})
        ProgressTracker("Audit", 20, emit=lambda text: flow.observe("rcc", text)).update(4, "private-detail")
        self.assertEqual(flow.snapshot()["progress"], [4, 20])
        self.assertNotIn("private-detail", str(flow.snapshot()))
        flow.observe("rcc", "NotImplementedError: get_queue_stats")
        self.assertFalse(flow.snapshot()["queues"])
        counts = dict(pending=3, in_progress=1, done=4, failed=0, total=8)
        flow.observe("rcc", json.dumps({"private-queue": dict(counts, payload="private-payload")}))
        self.assertEqual(flow.snapshot()["queues"], [counts])
        self.assertNotIn("private", str(flow.snapshot()))

    def test_file_handoffs_inform_only_and_cannot_invent_tasks(self):
        self.write("robot.yaml", "tasks: {Alpha: {}, Beta: {}, Gamma: {}}")
        self.write("devdata/env-in.json", '{"RC_WORKITEM_INPUT_PATH":"private-name"}')
        self.write("devdata/env-out.json", '{"RC_WORKITEM_OUTPUT_PATH":"private-name"}')
        robot = self.robot()
        self.assertEqual(robot["handoffs"], [["devdata/env-out.json", "devdata/env-in.json"]])
        self.assertNotIn("private-name", json.dumps(robot))
        self.assertTrue(all(not c.get("steps") for c in robot["choices"]))

    def test_discovery_without_adapter_or_sdk_does_not_touch_database(self):
        self.write("robot.yaml", "tasks: {Load: {shell: python main.py}}")
        self.write("main.py", "from actions.work_items import SQLiteAdapter\nSQLiteAdapter()")
        self.write("devdata/env.json", '{"RC_WORKITEM_ADAPTER":"SQLiteAdapter","RC_WORKITEM_DB_PATH":"new.db"}')
        before = sorted(self.root.rglob("*"))
        with patch("sqlite3.connect", side_effect=AssertionError), patch.dict("sys.modules", {"actions.work_items":None}):
            self.assertEqual(self.robot()["environments"], ["devdata/env.json"])
        self.assertEqual(before, sorted(self.root.rglob("*")))

    def test_inherited_environment_unmodified_by_discovery(self):
        robot = self.fixture()
        with patch.dict(os.environ, {"RC_WORKITEM_ADAPTER":"FileAdapter","BILL_RUN_ID":"external"}), \
                patch("runner.subprocess.Popen", return_value=Mock(stdout=io.BytesIO(), poll=lambda: 0)) as launch:
            Session().start(robot, "tasks", "Bundle")
            child = launch.call_args.kwargs["env"].copy()
            if PORT not in os.environ:
                child.pop(PORT, None)
            self.assertEqual(child, {**os.environ,"PYTHONUNBUFFERED":"1"})
            self.assertEqual(launch.call_count, 1)

    def test_unidentified_child_stays_a_command_and_inferred_roles_never_chain(self):
        self.write("robot.yaml", """
tasks:
  Alpha: {shell: python -m robocorp.tasks run tasks.py -t read}
  Beta: {shell: python -m robocorp.tasks run tasks.py -t write}
  Opaque: {shell: ./unknown}
""")
        self.write("tasks.py", """
from robocorp import workitems
def read():
    print(workitems.inputs.current)
def write():
    workitems.outputs.create({})
""")
        robot = self.robot()
        self.assertFalse(any(c.get("steps") for c in robot["choices"]))
        with patch("runner.launch", return_value=Mock(stdout=io.BytesIO(), poll=lambda: 0)) as launch:
            Session().start(robot, "tasks", "Opaque")
            launch.assert_called_once()
            self.assertEqual(launch.call_args.args[1:], ("tasks", "Opaque"))

    def test_observed_run_cannot_select_an_old_folder(self):
        from runner.reports import Reports
        robot = self.fixture()
        reports = Reports(robot)
        self.addCleanup(reports.close)
        self.write("runs/old/final/report.json", '{"counts":{"failed":2}}')
        reports.watch(self.root / "runs", None)
        reports.observe_run("==> [old] start")
        self.assertIsNone(reports.run_dir)
        self.write("runs/current/final/data.txt", "fresh")
        reports.observe_run("==> [current] start")
        reports.capture()
        self.assertEqual([f["name"] for f in reports.manifest()], ["final/data.txt"])

    def test_incomplete_optional_files_leave_tasks_available(self):
        self.write("robot.yaml", "tasks: {Package: {shell: python pack.py}}")
        self.write("pack.py", "import (")
        self.write("devdata/env-dev.json", "{")
        self.write("scripts/run_all.sh", 'echo "rcc run -t Package"')
        robot = self.robot()
        self.assertEqual([choice["task"] for choice in robot["choices"]], ["Package"])
        self.assertFalse(robot["environments"])


class WorkerResultsTests(unittest.TestCase):
    def finish(self, report, files=(), console=()):
        from runner.reports import Reports
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        snapshots = Reports({"path": str(root)}, root / "run")
        self.addCleanup(snapshots.close)
        for name in files:
            path = snapshots.run_dir / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"result")
        final = snapshots.run_dir / "final"
        final.mkdir(parents=True, exist_ok=True)
        (final / "report.json").write_text(json.dumps(report))
        flow = Workflow({})
        for source, message in console:
            flow.observe(source, message)
        snapshots.capture()
        flow.finish(snapshots)
        state = flow.snapshot()
        return state, {w["worker"]:w for w in state.get("workers", [])}, {f["name"]:f for f in snapshots.manifest()}

    def test_report_restores_work_and_artifact_owners_without_console_progress(self):
        names = [f"worker-{i}" for i in range(1,6)]
        files = [f"artifacts/item-{i}.zip" for i in range(122)]
        identities = [{"status":"succeeded", "final":{"worker_id":names[i%5],
                       "artifact":{"path":path, "bytes":999}}} for i,path in enumerate(files)]
        state,workers,manifest = self.finish(
            {"counts":{"accepted":122,"succeeded":122,"failed":0}, "identities":identities},
            files + ["logs/worker-1/launch-1/log.html","logs/console/worker-1.log","final/shared.zip"],
            [(name,"unrelated startup message") for name in names])
        self.assertEqual(state["done"],122)
        self.assertEqual([workers[name]["done"] for name in names],[25,25,24,24,24])
        self.assertTrue(all(w["measured"] for w in workers.values()))
        self.assertTrue(all(manifest[path]["source"] == names[i%5] for i,path in enumerate(files)))
        self.assertEqual(manifest[files[0]]["size"],6)
        self.assertTrue(manifest["logs/console/worker-1.log"]["diagnostic"])
        self.assertEqual(manifest["logs/console/worker-1.log"]["source"],"worker-1")
        self.assertEqual(manifest["final/shared.zip"]["source"],"pipeline")

    def test_attempts_are_not_double_counted_and_final_status_wins(self):
        report = {"workers":[{"worker_id":"worker-1","succeeded":1,"failed":2,"attempts":3},
                             {"worker_id":"worker-2","succeeded":1,"failed":0,"attempts":1}],
                  "identities":[{"status":"succeeded","attempts":[{"worker_id":"worker-1","status":"failed"}],
                                 "final":{"worker_id":"worker-2","artifact":"artifacts/ok.zip"}},
                                {"status":"failed","final":{"worker_id":"worker-1","status":"success"}}]}
        state,workers,files = self.finish(report,["artifacts/ok.zip"],[("worker-1","first - completed")])
        self.assertEqual(state["done"],2)
        self.assertEqual(workers["worker-1"]["attempts"],3)
        self.assertEqual((workers["worker-1"]["done"],workers["worker-1"]["failed"]),(0,1))
        self.assertEqual(files["artifacts/ok.zip"]["source"],"worker-2")

    def test_summaries_and_missing_evidence_are_distinct(self):
        state,workers,_ = self.finish({"workers":[{"worker_id":"east","succeeded":0,"failed":0},
            {"worker_id":"west","succeeded":2,"failed":1},None,{"worker_id":"unknown"}]},
            ["logs/worker-3/launch-1/log.html"])
        self.assertEqual(state["done"],3)
        self.assertTrue(workers["east"]["measured"])
        self.assertEqual(workers["west"]["failed"],1)
        self.assertFalse(workers["worker-3"]["measured"])
        self.assertNotIn("unknown",workers)

    def test_untrusted_or_ambiguous_paths_do_not_assign_shared_files(self):
        rows = [{"worker_id":w,"status":"completed","artifact":path} for w,path in [
            ("worker-1","artifacts/shared"), ("worker-2","artifacts/shared"),
            ("worker-2","../outside"), ("worker-3","logs/worker-1/one.log")]]
        _,_,files = self.finish({"results":rows},["artifacts/shared","logs/worker-1/one.log"])
        self.assertEqual(files["artifacts/shared"]["source"],"pipeline")
        self.assertEqual(files["logs/worker-1/one.log"]["source"],"worker-1")
        self.assertNotIn("../outside",files)
