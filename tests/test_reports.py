import io
import json
import os
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import Mock, patch

from fastapi.testclient import TestClient
from robocorp import log

from runner.__main__ import create_app
from runner.reports import CHUNK, Reports


class ReportTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.root = self.home / "robot"
        self.root.mkdir()
        self.output = self.root / "output"
        (self.root / "robot.yaml").write_text("tasks: {Test: {}}")
        self.app = create_app("http://testserver", "fixture", home=self.home / "data")
        self.client = self.enterContext(TestClient(self.app))
        self.client.headers["X-Runner-Key"] = "fixture"
        self.client.post("/library/add", json={"kind": "local", "source": str(self.root)}).raise_for_status()

    def run_task(self, write, code=0):
        def launch(*args, **kwargs):
            write()
            return Mock(stdout=io.BytesIO(b"from RCC\n"), poll=lambda: code)

        with patch("runner.launch", side_effect=launch):
            response = self.client.post("/start", json={"path": str(self.root), "group": "tasks", "task": "Test"})
            response.raise_for_status()
            packet = json.loads(self.client.get("/stream").text.splitlines()[-1])
            self.assertTrue(packet["final"])
            return "/runs/" + packet["run"]

    def listing(self, url):
        return {f["name"]: f for f in self.client.get(url + "/artifacts").json()}

    def test_retained_report_uses_original_bytes_even_after_failure_and_reuse(self):
        self.output.mkdir()
        (self.output / "old.txt").write_text("stale")
        nested = self.output / "a/b/c/d/e"
        nested.mkdir(parents=True)
        report = nested / "log.html"
        report.write_text("stale")
        first = self.run_task(lambda: report.write_text("<script>one()</script>"), code=10)
        second = self.run_task(lambda: report.write_text("<script>two()</script>"))
        third = self.run_task(lambda: None)
        self.assertEqual(self.listing(third), {})
        for url, marker in [(first, "one"), (second, "two")]:
            files = self.listing(url)
            self.assertEqual(list(files), ["a/b/c/d/e/log.html"])
            item, = files.values()
            self.assertEqual(set(item), {"id", "name", "kind", "size", "source", "diagnostic", "text"})
            self.assertFalse(item["diagnostic"])
            preview = self.client.get(url + "/reports/0")
            self.assertTrue(preview.headers["content-type"].startswith("text/plain"))
            self.assertIn(marker, preview.text)
            self.assertEqual(self.client.get(url + "/artifacts/0").content, preview.content)
            self.assertEqual(self.client.get(url + "/detail").json()["state"]["code"], 10 if url == first else 0)

    def test_zip_preserves_nested_binary_and_empty_files_without_links(self):
        payload = os.urandom(CHUNK * 3 + 3)

        def write():
            nested = self.output / "résultats"
            nested.mkdir(parents=True)
            (nested / "file.bin").write_bytes(payload)
            (self.output / "file.bin").touch()
            outside = self.home / "outside"
            outside.write_text("private")
            (self.output / "link").symlink_to(outside)
            (self.output / "directory").symlink_to(self.home)
            os.link(outside, self.output / "hard")
            os.mkfifo(self.output / "pipe")
            (self.output / "..\\file").touch()

        url = self.run_task(write)
        files = self.listing(url)
        self.assertEqual(set(files), {"file.bin", "résultats/file.bin"})
        self.assertTrue(self.client.get(url + "/detail").json()["state"]["warnings"])
        data = self.client.get(url + "/artifacts/" + str(files["résultats/file.bin"]["id"]))
        self.assertIn("attachment", data.headers["content-disposition"])
        self.assertEqual(data.content, payload)
        with zipfile.ZipFile(io.BytesIO(self.client.get(url + "/artifacts.zip").content)) as archive:
            self.assertEqual(sorted(archive.namelist()), sorted(files))
            self.assertEqual(archive.read("résultats/file.bin"), payload)
            self.assertEqual(archive.read("file.bin"), b"")

    def test_results_and_complete_zip_use_the_same_snapshot_and_ids(self):
        results = {"results.csv", "trace.log", "debug.json", "report.html", "log.html",
                   "batch/stdout.log", "batch/other.robolog", "batch/output.robolog",
                   "empty/output.robolog", "empty/log.html", "another/log.html"}
        diagnostics = {"stdout.log", "stderr.log", "journal.run", "environment_linux_amd64_freeze.yaml",
                       "output.robolog", "output_2.robolog", "another/output_12.robolog"}

        def write():
            for name in results | diagnostics:
                path = self.output / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("" if name == "empty/log.html" else name)

        url = self.run_task(write)
        files = self.listing(url)
        self.assertEqual({name for name, f in files.items() if f["diagnostic"]}, diagnostics)
        state = self.client.get(url + "/detail").json()["state"]
        self.assertEqual(state["artifacts"], len(results | diagnostics))
        self.assertEqual(state["results"], len(results))
        for suffix, expected in [("?results_only=true", results), ("", results | diagnostics)]:
            response = self.client.get(url + "/artifacts.zip" + suffix)
            with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
                self.assertEqual(set(archive.namelist()), expected)
        for name in diagnostics:
            self.assertEqual(self.client.get(url + "/artifacts/" + str(files[name]["id"])).text, name)

    def test_only_runtime_files_are_still_available(self):
        self.output.mkdir()
        url = self.run_task(lambda: (self.output / "stderr.log").write_text("diagnostic"), code=1)
        self.assertEqual(self.client.get(url + "/artifacts.zip?results_only=true").status_code, 404)
        self.assertEqual(self.client.get(url + "/artifacts.zip").status_code, 200)
        self.assertEqual(self.client.get(url + "/artifacts/0").text, "diagnostic")

    def test_text_previews_are_bounded_private_and_do_not_span_files(self):
        def write():
            self.output.mkdir()
            (self.output / "plain.txt").write_bytes(b"one")
            (self.output / "empty.csv").touch()
            (self.output / "large.log").write_bytes(b"a" * 70000)
            (self.output / "binary.txt").write_bytes(b"hi\x00")
            (self.output / "page.html").write_text("<script>bad()</script>")

        url = self.run_task(write)
        files = self.listing(url)
        def preview(name, **kwargs):
            return self.client.get(f"{url}/artifacts/{files[name]['id']}/text", **kwargs)
        self.assertEqual(preview("plain.txt",headers={"X-Runner-Key":""}).status_code, 403)
        self.assertEqual(preview("plain.txt").json(), {"content":"one","truncated":False})
        self.assertEqual(preview("empty.csv").json()["content"], "")
        self.assertEqual(preview("binary.txt").status_code, 415)
        self.assertTrue(preview("large.log").json()["truncated"])
        self.assertEqual(len(preview("large.log").json()["content"]), 65536)
        self.assertIn("application/json", preview("page.html").headers["content-type"])

    def test_text_preview_strips_only_a_leading_utf8_bom_and_preserves_download(self):
        bom = b"\xef\xbb\xbf"
        payload = bom + "résumé,東京\n".encode() + bom + b"\xff"
        self.output.mkdir()
        url = self.run_task(lambda: (self.output / "results.csv").write_bytes(payload))
        file = url + "/artifacts/0"
        preview = self.client.get(file + "/text")
        self.assertEqual(preview.json(), {"content": "résumé,東京\n\ufeff\ufffd", "truncated": False})
        self.assertEqual(self.client.get(file).content, payload)

    def test_standalone_sdk_log_decoded_and_masked(self):
        messages = []
        with log.add_in_memory_log_output(messages.append):
            log.start_run("Invoices")
            log.start_task("Check totals", __name__, __file__, 1)
            log.warn("password=hidden")
            log.end_task("Check totals", __name__, "PASS", "")
            log.end_run("Invoices", "PASS")
        self.output.mkdir()
        url = self.run_task(lambda: (self.output / "output.robolog").write_text("".join(messages)))
        raw = self.listing(url)["output.robolog"]
        self.assertEqual(raw["kind"], "events")
        events = self.client.get(url + "/reports/" + str(raw["id"])).json()
        self.assertIn(["Task", "Check totals"], [e[1:] for e in events])
        self.assertIn(["Warning", "[REDACTED]"], [e[1:] for e in events])
        self.assertNotIn("hidden", str(events))

    def test_downloads_private_indexed_and_evicted(self):
        self.output.mkdir()
        url = self.run_task(lambda: (self.output / "result").write_text("hello"))
        for route in ("/detail", "/artifacts", "/artifacts/0", "/artifacts.zip", "/reports/0"):
            self.assertEqual(self.client.get(url + route, headers={"X-Runner-Key": ""}).status_code, 403)
            self.assertEqual(self.client.get(url + route, headers={"Origin": "null"}).status_code, 403)
        for route in ("/artifacts/1", "/artifacts/-1", "/reports/0"):
            self.assertEqual(self.client.get(url + route).status_code, 404)
        for _ in range(20):
            self.run_task(lambda: None)
        self.assertEqual(self.client.get(url + "/artifacts/0").status_code, 404)

    def test_pipeline_live_reports_each_launch_and_final_outputs_only(self):
        run = self.root / "runs/test"
        snapshot = Reports({"path": str(self.root)}, run)
        self.addCleanup(snapshot.close)
        public = ["dashboard.html", "manifest.json", "final/all-repos.zip", "final/jatt/demo.haul.tar.zst",
                  "artifacts/example.zip", "logs/worker-1/launch-1/output.robolog", "logs/console/worker-1.log"]
        html = [f"logs/{source}/launch-{number}/log.html" for source, number in
                [("worker-1", 1), ("worker-1", 2), ("worker-2", 1), ("reporter", 1), ("producer", 1)]]
        for name in public + html + ["workitems.db", "workitems.db-wal", "work_item_files/input", "config",
                                     "final/queue.sqlite", "logs/workitems.db-shm"]:
            path = run / name
            path.parent.mkdir(exist_ok=True, parents=True)
            path.write_text(name + "</html>")
        snapshot.capture(final=False)
        reports = snapshot.manifest()
        self.assertEqual(sorted(f["name"] for f in reports), sorted(html))
        self.assertEqual(sum(f["source"] == "worker-1" for f in reports), 2)
        self.output.mkdir()
        (self.output / "extra.json").touch()
        snapshot.capture()
        classified = {f["name"] for f in snapshot.manifest() if f["diagnostic"]}
        self.assertEqual(classified, {"logs/worker-1/launch-1/output.robolog", "logs/console/worker-1.log"})
        archive = snapshot.download()
        snapshot.close()
        with zipfile.ZipFile(io.BytesIO(b"".join(archive.stream(True)))) as bundle:
            self.assertEqual(sorted(bundle.namelist()), sorted(public + html + ["output/extra.json"]))
        with self.assertRaises(IndexError):
            snapshot.download()

    def test_limits_report_missing_files_and_preserve_download_for_large_preview(self):
        self.output.mkdir()
        with patch("runner.reports.RESERVE", 2**63):
            url = self.run_task(lambda: (self.output / "large").touch())
        self.assertTrue(self.client.get(url + "/detail").json()["state"]["warnings"])
        self.assertFalse(self.listing(url))
        url = self.run_task(lambda: (self.output / "log.html").write_text("hello"))
        with patch("runner.__main__.MAX_PREVIEW", 4):
            self.assertEqual(self.client.get(url + "/reports/0").status_code, 413)
        self.assertEqual(self.client.get(url + "/artifacts/0").content, b"hello")

    def test_symlink_output_and_paths_outside_robot_are_never_read(self):
        self.output.symlink_to(self.home)
        for path in (self.output, self.root, self.home, self.root / "../other"):
            snapshot = Reports({"path": str(self.root), "output": str(path)})
            self.addCleanup(snapshot.close)
            snapshot.capture()
            self.assertTrue(snapshot.summary()["warnings"])
            self.assertEqual(snapshot.manifest(), [])
