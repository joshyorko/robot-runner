"""Optional Fetch Repos integration via its public script and run artifacts."""

import json
import os
import re
import signal
import subprocess
import threading
import uuid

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
        self.workers = {}
        self.total = 0

    def start(self, org, workers):
        if not ORG_RE.fullmatch(org):
            raise ValueError("Enter a GitHub user or organization.")
        self.run_dir.mkdir(parents=True)
        self.env = {k: v for k, v in os.environ.items()
                    if k != "FRB_INPUT_FILE" and not k.startswith("RC_WORKITEM_")}
        self.env.update(FRB_ORG=org, FRB_RUN_ID=self.run_id, FRB_MAX_WORKERS=str(workers),
                        FRB_LIVE_CONSOLE="1", FRB_STATE_DIR=str(self.run_dir.parent.parent))
        with (self.run_dir / "assistant-pipeline.log").open("wb") as out:
            self.proc = subprocess.Popen(
                ["bash", "scripts/run_pipeline.sh"], cwd=self.root, env=self.env,
                stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT, start_new_session=True)
        threading.Thread(target=self._wait, daemon=True).start()
        return self

    def _wait(self):
        try:
            code = self.proc.wait()
            if self.cancelled:
                with (self.run_dir / "assistant-pipeline.log").open("ab") as out:
                    subprocess.run([self.env.get("RCC") or "rcc", "run", "-t", "Reporter", "--silent"],
                                   cwd=self.root, env=self.env, stdout=out, stderr=subprocess.STDOUT,
                                   timeout=900)
            self.report = json.loads((self.run_dir / "final/report.json").read_text())
            if code and self.report.get("success"):
                self.error = f"Pipeline exited with {code}"
        except (OSError, ValueError, subprocess.TimeoutExpired) as exc:
            self.error = str(exc)
        finally:
            self.finished = True

    def cancel(self):
        if self.proc.poll() is None:
            self.cancelled = True
            try:
                os.killpg(self.proc.pid, signal.SIGTERM)
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(self.proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass

    def observe(self, source, line):
        # Use the same incremental stream as the console. No queue or SDK access.
        if source == "pipeline" and line.startswith("==> ["):
            stage = line.partition("] ")[2].split()
            if stage:
                self.stage = stage[0]
            for word in stage:
                if word.startswith("pending=") and word[8:].isdigit():
                    self.total = int(word[8:])
        if not source.startswith("worker-"):
            return
        worker = self.workers.setdefault(source, dict(worker=source, repo=None, done=0, failed=0, starting=True))
        message = line.removeprefix(f"[{source}] ")
        repo, _, action = message.partition(" - ")
        if action == "processing":
            worker.update(repo=repo, starting=False)
        elif action.startswith(("archived", "failed")):
            worker["done" if action.startswith("archived") else "failed"] += 1
            worker.update(repo=None, starting=False)
        elif "queue drained" in message:
            worker.update(repo=None, starting=False)

    def snapshot(self):
        workers = [dict(w) for w in self.workers.copy().values()]
        counts = (self.report or {}).get("counts", {})
        return dict(finished=self.finished, stage="done" if self.finished else self.stage,
                    total=counts.get("accepted", self.total), workers=workers,
                    finished_items=counts.get("succeeded", 0) + counts.get("failed", 0) if counts else
                    sum(w["done"] + w["failed"] for w in workers),
                    report=self.report, error=self.error, cancelled=self.cancelled, run_dir=str(self.run_dir))
