"""Observe a project's own orchestration. Runner never schedules inferred steps."""

import json
import re
import time

WORKER = re.compile(r"(?:worker|consumer)[-_ ]?\d+$", re.I)
PROGRESS = re.compile(r"(.+?) - (processing|started|completed|succeeded|done|archived|failed|error)\b", re.I)


TRACKER = re.compile(r"\[[#-]{20}\]\s+\d{1,3}% \((\d{1,12})/(\d{1,12})\)")
STATS = ("pending", "in_progress", "done", "failed", "total")


def queue_counts(value):
    """Only accept an already emitted get_queue_stats result, never item records."""
    if not isinstance(value, dict):
        return []
    records = [value] if "total" in value else list(value.values())
    if not 0 < len(records) <= 32:
        return []
    result = []
    for row in records:
        if not isinstance(row, dict) or not all(type(row.get(k)) is int and 0 <= row[k] < 10**12 for k in STATS):
            return []
        result.append({key: row[key] for key in STATS})
    return result


class Workflow:
    def __init__(self, choice):
        self.launcher = bool(choice.get("steps"))
        self.steps = []
        self.progress = None
        self.queues = []
        self.stage = "starting"
        self.stage_start = None
        self.durations = {}
        self.results = {}
        self.workers = {}
        self.total = 0
        self.counts = {}
        self.verdict = None
        self.finished = False

    def transition(self, name):
        if self.stage == name:
            return
        now = time.monotonic()
        if self.stage_start is not None:
            self.durations[self.stage] = now - self.stage_start
        self.stage, self.stage_start = name, now

    def observe(self, source, line):
        if match := TRACKER.search(line):
            self.progress = [int(match[1]), int(match[2])]
        if line.startswith("{"):
            try:
                stats = queue_counts(json.loads(line))
                if stats:
                    self.queues = stats
            except (ValueError, RecursionError):
                pass
        if source in {"pipeline", "rcc"}:
            marker = re.match(r"==> (?:\[[^\]]+\] )?([\w.-].*)", line)
            if marker:
                label = marker[1]
                name = re.split(r" (?=failed\b|skipped\b|joined\b|\d+\b|\w+=)", label, maxsplit=1)[0][:80]
                details = label[len(name):]
                if name == "done":
                    self.transition(name)
                    return
                if not any(step["task"] == name for step in self.steps):
                    self.steps.append(dict(task=name, source=name, parallel=False))
                self.transition(name)
                result = details.strip().split(" ")[0]
                if result in ("failed", "skipped"):
                    self.results[name] = result
                pending = re.search(r"\bpending=(\d{1,12})\b", details)
                if pending:
                    self.total = int(pending[1])
            return
        if not WORKER.fullmatch(source):
            return
        for step in self.steps:
            if step["task"] == self.stage:
                step.update(source="@workers", parallel=True)
        worker = self.workers.setdefault(source, dict(worker=source, item=None, last=None, done=0,
                                                      failed=0, starting=True, recent=[]))
        message = line.removeprefix(f"[{source}] ")
        progress = PROGRESS.match(message)
        if progress:
            item, action = progress.groups()
            if action.lower() in ("processing", "started"):
                worker.update(item=item, starting=False)
            else:
                result = "failed" if action.lower() in ("failed", "error") else "done"
                worker[result] += 1
                worker.update(item=None, last=item, starting=False,
                              recent=worker["recent"][-23:] + [dict(item=item, result=result)])
        elif "queue drained" in message:
            worker.update(item=None, starting=False)

    def finish(self, reports):
        self.transition("done")
        self.finished = True
        if not reports or not reports.run_dir:
            return
        item = reports.items.get("final/report.json")
        if not item or item["size"] > 4 * 1024 * 1024:
            return
        try:
            data = reports.download(item["id"])
            report = json.loads(b"".join(data.stream(False)))
            if isinstance(report, dict):
                if isinstance(report.get("counts"), dict):
                    self.counts = {k: v for k, v in report["counts"].items()
                                   if k in {"accepted", "succeeded", "failed", "rejected"} and type(v) is int}
                if isinstance(report.get("verdict"), str):
                    self.verdict = report["verdict"][:80]
        except (IndexError, OSError, ValueError, RecursionError):
            pass  # Summaries are optional. Process exit status is authoritative.

    def snapshot(self):
        signals = dict(progress=self.progress, queues=self.queues)
        if not self.steps and not self.workers:
            return signals
        workers = [dict(w) for w in self.workers.copy().values()]
        workers.sort(key=lambda w: int(re.search(r"\d+$", w["worker"])[0]))
        durations = self.durations.copy()
        if self.stage_start is not None and not self.finished:
            durations[self.stage] = int(time.monotonic() - self.stage_start)
        counts = self.counts
        done = (counts.get("succeeded", 0) + counts.get("failed", 0) if "succeeded" in counts else
                sum(w["done"] + w["failed"] for w in workers))
        return dict(**signals, stage=self.stage, steps=[dict(s) for s in self.steps], workers=workers,
                    durations=durations, done=done,
                    counts=counts, total=counts.get("accepted", self.total), verdict=self.verdict,
                    stage_results=self.results.copy())
