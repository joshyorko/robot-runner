import io
import json
import os
import shutil
import socket
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from runner import Session, catalog
from runner.console import Console
from runner.live import MAX_EVENTS, MAX_LINE, PORT, identifiers


def wait_for(predicate, seconds=3):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(.02)
    raise AssertionError("Expected live log condition did not arrive")


def record(task, message):
    return (f'M a:"{task}"\nM b:"module"\nM c:"task.py"\nM d:""\n'
            f'P e:a|b|c|d|1\nST e|0.1\nM f:{json.dumps(message, ensure_ascii=False)}\nL I|f|e|1|0.2\n').encode()


class LiveTests(unittest.TestCase):
    def setUp(self):
        self.live = Console().live
        self.addCleanup(self.live.close)

    def connect(self):
        env = {}
        self.live.start(env)
        self.address = ("127.0.0.1", int(env[PORT]))
        return self.enterContext(socket.create_connection(self.address, timeout=2))

    def test_per_connection_memos_and_fragmented_utf8_before_eof(self):
        one = self.connect()
        two = self.enterContext(socket.create_connection(self.address, timeout=2))
        data = record("first", "[worker-2] café")
        split = data.index(b"\xc3") + 1
        one.sendall(data[:split])
        two.sendall(record("second", "[worker-1] text"))
        wait_for(lambda: len(self.live.after(0)) == 3)
        one.sendall(data[split:])
        wait_for(lambda: len(self.live.after(0)) == 4)
        claims = {e["task"]: e["refs"]["worker"] for e in self.live.after(0) if e["refs"]}
        self.assertEqual(claims, {"first":"worker-2", "second":"worker-1"})
        self.assertEqual(self.live.after(3)[0]["seq"], 4)
        self.live.close()
        self.assertFalse(self.live.clients)
        self.assertFalse(self.live.acceptor.is_alive())
        with self.assertRaises(OSError):
            socket.create_connection(self.address, timeout=1)

    def test_no_scope_bleed_or_raw_values(self):
        ident = json.dumps(dict(item_id="private-item", owner_id="private-owner", worker_id="worker-1",
                                epoch=2, payload={"secret":"private-payload"}))
        raw = record("process", ident) + (
            b'M z:"private-argument"\nEA z|b|z\nC b|z|0.3\nTBV z|b|z\nAS e|z|b|z|0.4\n'
            b'L W|z|e|1|0.5\nET b|z|0.6\n')
        self.live.decode(io.StringIO(raw.decode()))
        events = self.live.after(0)
        self.assertEqual(len(events), 4)
        self.assertEqual(events[1]["refs"]["epoch"], "2")
        self.assertFalse(events[2]["refs"])
        self.assertNotIn("private", json.dumps(events))
        self.assertEqual(identifiers('[worker-1] {"worker_id":"worker-2"}'), {})
        self.assertEqual(identifiers('{"worker_id":"a","worker_id":"b"}'), {})

    def test_port_preconfigured_and_unavailable(self):
        env = {PORT:"12345"}
        self.live.start(env)
        self.assertIsNone(self.live.server)
        self.assertEqual(env[PORT], "12345")
        with patch("runner.live.socket.socket", side_effect=OSError):
            self.live.start({})
        self.assertIsNone(self.live.server)

    def test_environment_file_owns_its_listener(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        (root / "robot.yaml").write_text("tasks: {Test: {}}")
        (root / "devdata").mkdir()
        (root / "devdata/env.json").write_text(json.dumps({PORT: "54321", "RC_WORKITEM_ADAPTER": "FileAdapter"}))
        session = Session()
        with patch.dict(os.environ, {}, clear=True), patch("runner.launch") as launch:
            launch.return_value = Mock(stdout=io.BytesIO(), poll=lambda: 0)
            session.start(catalog(root)["robots"][0], "tasks", "Test", environment="devdata/env.json")
            self.assertNotIn(PORT, launch.call_args.kwargs["env"])
            self.assertIsNone(session.console.live.server)

    def test_log_id_does_not_imply_identity_or_deduplicate_attempts(self):
        for epoch in (1, 2):
            data = record("process", json.dumps({"item_id":"A", "claim_epoch":epoch, "claim_owner":str(epoch)}))
            self.live.decode(io.StringIO("ID 1|same-stream-id\n" + data.decode()))
        refs = [e["refs"] for e in self.live.after(0) if e["refs"]]
        self.assertEqual([r["epoch"] for r in refs], ["1","2"])
        self.assertEqual(refs[0]["item"], refs[1]["item"])
        self.assertNotEqual(refs[0]["owner"], refs[1]["owner"])
        self.assertTrue(all("worker" not in r for r in refs))

    def test_stop_closes_idle_connection_and_acceptor(self):
        session = Session()
        session.console = Console()
        session.console.live = self.live
        session.console.reports = Mock(output=None, run_dir=None)
        session.process = Mock(poll=lambda: None)
        self.connect()
        wait_for(lambda: self.live.clients)
        with patch("runner.stop_group"):
            session.stop(session.console.id)
        self.assertFalse(self.live.clients)
        self.assertFalse(self.live.acceptor.is_alive())

    def test_failed_launch_releases_socket(self):
        robot = dict(path="/tmp", choices=[dict(group="tasks",task="demo",fields=[])])
        with patch.dict(os.environ, {}, clear=True), patch("runner.launch", side_effect=OSError) as start:
            with self.assertRaises(OSError):
                Session().start(robot, "tasks", "demo")
            port = int(start.call_args.kwargs["env"][PORT])
            self.assertNotIn(PORT, os.environ)
        with self.assertRaises(OSError):
            socket.create_connection(("127.0.0.1",port), timeout=1)

    def test_limits_and_invalid_records_do_not_stop_other_clients(self):
        bad = self.connect()
        bad.sendall(b"X not-a-record\n")
        wait_for(lambda: self.live.limited)
        with socket.create_connection(self.address,timeout=1) as client:
            client.sendall(record("valid", "text"))
            wait_for(lambda: len(self.live.after(0)) == 2)
        self.live.decode(io.StringIO('M a:"PASS"\n' + "ER a|1\n" * (MAX_EVENTS + 1)))
        self.assertEqual(len(self.live.after(0)), MAX_EVENTS)
        bad.sendall(b"\xff\n" + b"x" * (MAX_LINE + 1) + b"\n" + record("after", "still here"))
        wait_for(lambda: self.live.after(0)[-1]["task"] == "after")

    def test_burst_crosses_old_record_memo_and_size_limits_without_disconnect(self):
        client = self.connect()
        client.settimeout(15)
        client.sendall(record("consumer", "begin") + b'M m:"METHOD"\nM p:"PASS"\n')
        client.sendall(b"SE e|m|0.3\n"*100_100)
        client.sendall(b"".join(f'M token{x}:"{"z"*150}"\n'.encode() for x in range(18_000)))
        client.sendall(b'SE e|m|0.4\nET p|d|0.5\n')
        client.shutdown(socket.SHUT_WR)
        self.assertEqual(client.recv(1), b"")
        self.assertFalse(self.live.limited)
        events = self.live.after(0)
        self.assertEqual(events[-1]["label"], "Task ended · PASS")
        self.assertEqual(events[-2]["repeat"], 100101)
        self.assertEqual(events[-2]["task"], "consumer")

    def test_middle_locations_and_their_dependencies_survive_multiple_rollovers(self):
        client = self.connect()
        client.settimeout(10)
        with self.assertNoLogs("robocorp.log._decoder", level="WARNING"):
            client.sendall(b'M lib:"tasks"\nM path:"tasks.py"\nM doc:""\n')
            client.sendall(b"".join(f'M a{i}:"input"\n'.encode() for i in range(6000)))
            client.sendall(b'M name:"add_file"\nM method:"METHOD"\nP agd:name|lib|path|doc|1\n')
            client.sendall(b"".join(f'M b{i}:"output"\n'.encode() for i in range(6000)))
            client.sendall(b'P agg:name|lib|path|doc|2\n')
            client.sendall(b"".join(f'M c{i}:"value"\n'.encode() for i in range(40_000)))
            client.sendall(b'SE agd|method|1\nSE agg|method|2\n' * 50)
            client.shutdown(socket.SHUT_WR)
            self.assertEqual(client.recv(1), b"")
        self.assertFalse(self.live.limited)
        event, = self.live.after(0)
        self.assertEqual((event["label"], event["repeat"]), ("Step · add_file", 100))

    def test_incomplete_location_is_skipped_without_losing_subsequent_events(self):
        client = self.connect()
        with self.assertNoLogs("robocorp.log._decoder", level="WARNING"):
            client.sendall(b'P agd:missing|s|t|u|1\nSE agd|f|1\nST unknown|1\nL I|f|unknown|1\n')
            client.sendall(record("continued", "ok"))
            client.shutdown(socket.SHUT_WR)
            self.assertEqual(client.recv(1), b"")
        self.assertTrue(self.live.limited)
        self.assertEqual(self.live.after(0)[-1]["task"], "continued")

    def test_transport_noise_cannot_evict_task_results(self):
        console = Console()
        warning = b"Error sending data to ROBOCORP_TASKS_LOG_LISTENER_PORT (49407)."
        console.write("worker-3", b"item - completed"+warning)
        for _ in range(1200):
            console.write("worker-4",warning)
        console.write("worker-3", b"consumer"+warning+b" status: PASS")
        self.assertEqual([r[-1] for r in console.after(0)], ["item - completed","consumer status: PASS"])
        self.assertEqual(console.send_errors,1202)

    def test_interleaved_worker_lines_and_event_positions(self):
        console = Console()
        console.workflow = Mock()
        console.write("rcc", b"[worker-1] A - processing[worker-2] B - processing")
        console.live.decode(io.StringIO(record("process", "started").decode()))
        console.write("rcc", b"end")
        self.assertEqual([row[2] for row in console.after(0)], ["worker-1", "worker-2", "rcc"])
        self.assertEqual([event["after_line"] for event in console.live.after(0)], [2, 2])

    def test_fatal_decoder_error_drains_sender_until_eof(self):
        with patch.object(self.live,"decode",side_effect=RuntimeError):
            client = self.connect()
            client.settimeout(5)
            wait_for(lambda: self.live.limited)
            client.sendall(b'x'*2_000_000)
            client.shutdown(socket.SHUT_WR)
            self.assertEqual(client.recv(1), b'')


@unittest.skipUnless(os.getenv("RUNNER_LIVE_RCC") == "1", "opt in to provisioning the real Tasks fixture")
class RealRccTests(unittest.TestCase):
    def test_concurrent_tasks_and_reassigned_claim(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        root = Path(tmp) / "demo"
        shutil.copytree(Path(__file__).parent / "fixtures/live", root)
        robot, = catalog(root)["robots"]
        self.assertNotIn(PORT, os.environ)
        session = Session()
        self.addCleanup(session.stop)
        session.start(robot, "tasks", "Concurrent")
        console = session.console
        self.addCleanup(console.reports.close)
        def claims():
            return [e for e in console.live.after(0) if "epoch" in e["refs"]]
        try:
            wait_for(lambda: len(claims()) >= 2 or console.closed, 100)
            self.assertIsNone(session.process.poll())
            self.assertEqual({e["refs"]["worker"] for e in claims()}, {"worker-1", "worker-2"})
            self.assertTrue(all(e["task"] == "process" for e in claims()))
            self.assertTrue(any(e["label"] == "Step · check_invoice" and e["task"] == "process"
                                for e in console.live.after(0)))
            wait_for(lambda: sum(e["label"] == "Progress 1 / 4" for e in console.live.after(0)) == 2)
        finally:
            (root / "continue").touch()
        wait_for(lambda: console.closed, 30)
        self.assertEqual(session.process.returncode, 0)
        self.assertFalse(console.live.limited)
        self.assertEqual(len(claims()), 4)
        first, = [e["refs"] for e in claims() if e["refs"].get("worker") == "worker-1"]
        reassigned, = [e["refs"] for e in claims() if "attempt" in e["refs"]]
        self.assertEqual(first["item"], reassigned["item"])
        self.assertNotEqual(first["owner"], reassigned["owner"])
        self.assertEqual((reassigned["worker"], reassigned["epoch"]), ("worker-2", "2"))
        self.assertIn("queue", reassigned)
        self.assertIn("launch", reassigned)
        self.assertNotIn("worker", claims()[-1]["refs"])
        self.assertNotIn("private detail", json.dumps(console.live.after(0)))
        files = console.reports.manifest()
        for kind in ("html", "events"):
            self.assertEqual(sum(f["kind"] == kind for f in files), 2)
        self.assertFalse(console.live.clients)
        session.start(robot, "tasks", "Plain")
        self.addCleanup(session.console.reports.close)
        wait_for(lambda: session.console.closed, 30)
        self.assertEqual(session.process.returncode, 0)
        self.assertFalse(session.console.live.after(0))
        self.assertIn("console fallback", str(session.console.after(0)))
