"""Optional Fetch Repos integration via its public script and run artifacts."""

import json
import os
import re
import subprocess
import threading
import time
import uuid
from pathlib import Path

from runner.processes import stop_group
from runner.reports import open_file

ORG_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]{0,38}")


def supported(root, tasks):
    return ({"Producer", "QueueStatus", "Consumer", "Reporter", "AssistantOrg"} <= set(tasks)
            and (root / "scripts/run_pipeline.sh").is_file()
            and (root / "fetchbot/launch.py").is_file())


class Pipeline:
    def __init__(self, root):
        self.root = root
        self.run_id = f"run-{uuid.uuid4().hex}"
        self.run_dir = root / os.getenv("FRB_STATE_DIR", ".fetch-repos") / "runs" / self.run_id
        self.finished = self.cancelled = False
        self.report = self.error = None
        self.stage = "starting"
        self.stage_start = None
        self.finished_at = None
        self.durations = {}
        self.stage_results = {}
        self.capsule = self.archive = None
        self.jatt_error = False
        self.workers = {}
        self.total = 0
        self.jatt = False
        self.stop_lock = threading.Lock()

    def start(self, org, workers, *, jatt=False):
        if not ORG_RE.fullmatch(org):
            raise ValueError("Enter a GitHub user or organization.")
        self.jatt = jatt
        self.run_dir.mkdir(parents=True)
        self.env = {k: v for k, v in os.environ.items()
                    if k != "FRB_INPUT_FILE" and not k.startswith("RC_WORKITEM_")}
        self.env.update(FRB_ORG=org, FRB_RUN_ID=self.run_id, FRB_MAX_WORKERS=str(workers),
                        PYTHONUNBUFFERED="1", FRB_LIVE_CONSOLE="1", FRB_STATE_DIR=str(self.run_dir.parent.parent))
        # Fetch Repos JATT runs the pipeline itself for a fresh run ID, then packs
        # its reconciled report. Keep both phases in one cancellable process group.
        command = ([self.env.get("RCC") or "rcc", "run", "-s", "robot-runner-target", "-t", "JATT", "--silent"]
                   if jatt else ["bash", "scripts/run_pipeline.sh"])
        with (self.run_dir / "assistant-pipeline.log").open("wb") as out:
            self.proc = subprocess.Popen(
                command, cwd=self.root, env=self.env,
                stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT, start_new_session=True)
        threading.Thread(target=self._wait, daemon=True).start()
        return self

    def _wait(self):
        try:
            code = self.proc.wait()
            with self.stop_lock:
                cancelled = self.cancelled
            if cancelled and not (self.run_dir / "final/report.json").is_file():
                with (self.run_dir / "assistant-pipeline.log").open("ab") as out:
                    subprocess.run([self.env.get("RCC") or "rcc", "run", "-t", "Reporter", "--silent"],
                                   cwd=self.root, env=self.env, stdout=out, stderr=subprocess.STDOUT,
                                   timeout=900)
            with open_file(self.run_dir / "final/report.json") as stream:
                self.report = json.load(stream)
            archive = self.run_dir / "final/all-repos.zip"
            if self._available("final/all-repos.zip") and not self.report.get("final_archive", {}).get("error"):
                self.archive = str(archive)
            if (self.jatt and not cancelled and self.report.get("complete")
                    and (self.report.get("success") or self.env.get("FRB_REQUIRE_SUCCESS") != "1")):
                haul = self.report.get("jatt", {}).get("haul")
                if code or not self._available(haul) or not haul.endswith(".haul.tar.zst"):
                    self.jatt_error = True
                    self.error = "JATT did not produce a capsule."
                else:
                    self.capsule = str(self.run_dir / haul)
            elif code and not self.cancelled and self.report.get("success"):
                self.error = f"Pipeline exited with {code}"
        except (OSError, ValueError, subprocess.TimeoutExpired) as exc:
            self.error = str(exc)
        finally:
            self.finished_at = time.monotonic()
            self.finished = True

    def _available(self, relative):
        if not isinstance(relative, str) or Path(relative).is_absolute():
            return False
        try:
            with open_file(self.run_dir / relative):
                return True
        except (OSError, ValueError):
            return False

    def cancel(self):
        with self.stop_lock:
            if not self.cancelled and self.proc.poll() is None:
                self.cancelled = True
                stop_group(self.proc)

    def observe(self, source, line):
        # Use the same incremental stream as the console. No queue or SDK access.
        if source == "pipeline" and line.startswith("==> ["):
            stage = line.partition("] ")[2].split()
            if stage and stage[0] in {"producer", "consumers", "reporter", "done"}:
                name = "jatt" if self.jatt and stage[0] == "done" else stage[0]
                if name != self.stage:
                    now = time.monotonic()
                    if self.stage_start is not None:
                        self.durations[self.stage] = now - self.stage_start
                    self.stage, self.stage_start = name, now
                if len(stage) > 1 and stage[1] in {"failed", "skipped"}:
                    self.stage_results[name] = stage[1]
            for word in stage:
                if word.startswith("pending=") and word[8:].isdigit():
                    self.total = int(word[8:])
        if not re.fullmatch(r"worker-\d+", source):
            return
        worker = self.workers.setdefault(source, dict(worker=source, repo=None, last=None, done=0,
                                                      failed=0, starting=True, recent=[]))
        message = line.removeprefix(f"[{source}] ")
        repo, _, action = message.partition(" - ")
        if action == "processing":
            worker.update(repo=repo, starting=False)
        elif action.startswith(("archived", "failed")):
            result = "done" if action.startswith("archived") else "failed"
            worker[result] += 1
            worker.update(repo=None, last=repo, starting=False,
                          recent=worker["recent"][-23:] + [dict(repo=repo, result=result)])
        elif "queue drained" in message:
            worker.update(repo=None, starting=False)

    def snapshot(self):
        workers = [dict(w) for w in self.workers.copy().values()]
        workers.sort(key=lambda w: int(w["worker"].split("-")[-1]))
        counts = (self.report or {}).get("counts", {})
        durations = self.durations.copy()
        if self.stage_start is not None and self.stage != "done":
            durations[self.stage] = max(0, int((self.finished_at or time.monotonic()) - self.stage_start))
        return dict(finished=self.finished, stage="done" if self.finished else self.stage,
                    durations=durations, stage_results=self.stage_results.copy(),
                    total=counts.get("accepted", self.total), workers=workers,
                    finished_items=counts.get("succeeded", 0) + counts.get("failed", 0) if counts else
                    sum(w["done"] + w["failed"] for w in workers),
                    jatt=self.jatt, capsule=self.capsule, zip=self.archive, jatt_error=self.jatt_error,
                    report=self.report, error=self.error, cancelled=self.cancelled, run_dir=str(self.run_dir))
