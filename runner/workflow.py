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


def worker_state(name):
    return dict(worker=name, item=None, last=None, done=0, failed=0, starting=True,
                recent=[], measured=False, attempts=None, abandoned=0)


def worker_id(record):
    name = record.get("worker_id")
    if (isinstance(name, str) and re.fullmatch(r"[\w.-]{1,80}", name)
            and name.lower() not in {"unknown", "pipeline", "rcc"}):
        return name


def count(value):
    return type(value) is int and 0 <= value < 10**12


def records(value):
    if isinstance(value, list):
        yield from (row for row in value if isinstance(row, dict))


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
        worker = self.workers.setdefault(source, worker_state(source))
        message = line.removeprefix(f"[{source}] ")
        progress = PROGRESS.match(message)
        if progress:
            item, action = progress.groups()
            if action.lower() in ("processing", "started"):
                worker.update(item=item, starting=False)
            else:
                result = "failed" if action.lower() in ("failed", "error") else "done"
                worker[result] += 1
                worker.update(item=None, last=item, starting=False, measured=True,
                              recent=worker["recent"][-23:] + [dict(item=item, result=result)])
        elif "queue drained" in message:
            worker.update(item=None, starting=False)

    def reconcile(self, report, reports):
        workers = self.workers.copy()
        for row in records(report.get("workers")):
            name = worker_id(row)
            if not name:
                continue
            current = dict(workers.get(name) or worker_state(name))
            workers[name] = current
            for field in ("attempts", "abandoned", "busy_ms"):
                if count(row.get(field)):
                    current[field] = row[field]
            done = row.get("succeeded", row.get("completed"))
            if count(done) and count(row.get("failed")):
                current.update(done=done, failed=row["failed"], measured=True, item=None, starting=False)

        # Worker summaries may count retries. If the report has final item outcomes,
        # replace attempt totals instead of adding them to the observed console counts.
        totals = {}
        owners = {}
        for row in records(report.get("identities", report.get("results"))):
            final = row.get("final", row)
            if not isinstance(final, dict):
                continue
            name = worker_id(final)
            if not name:
                continue
            status = row.get("status") or final.get("status")
            if status in ("success", "succeeded", "completed", "failed", "failure"):
                totals.setdefault(name, [0, 0])[int(status in ("failed", "failure"))] += 1
            artifact = final.get("artifact")
            path = artifact.get("path") if isinstance(artifact, dict) else artifact
            if isinstance(path, str) and path in reports.items:
                if owners.setdefault(path, name) != name:
                    owners[path] = None
        if totals:
            # Partial reports can omit some workers. Do not erase independent
            # measurements unless the final rows account for the entire run.
            accounted = sum(sum(pair) for pair in totals.values())
            expected = self.counts.get("succeeded", 0) + self.counts.get("failed", 0)
            complete = "succeeded" in self.counts and accounted == expected
            for name in (workers.keys() | totals.keys() if complete else totals.keys()):
                done, failed = totals.get(name, (0, 0))
                previous = workers.get(name) or worker_state(name)
                workers[name] = dict(previous, done=done, failed=failed, measured=True,
                                     starting=False, item=None)
        reports.assign_workers(owners)
        self.workers = workers

    def finish(self, reports):
        self.transition("done")
        self.finished = True
        if not reports or not reports.run_dir:
            return
        for item in reports.items.values():
            source = item["source"]
            if WORKER.fullmatch(source):
                self.workers.setdefault(source, worker_state(source))
        item = reports.items.get("final/report.json")
        if not item or item["size"] > 32 * 1024 * 1024:
            return
        try:
            data = reports.download(item["id"])
            report = json.loads(b"".join(data.stream(False)))
            if isinstance(report, dict):
                if isinstance(report.get("counts"), dict):
                    self.counts = {k: v for k, v in report["counts"].items()
                                   if k in {"accepted", "succeeded", "failed", "rejected"} and count(v)}
                if isinstance(report.get("verdict"), str):
                    self.verdict = report["verdict"][:80]
                self.reconcile(report, reports)
        except (IndexError, OSError, ValueError, RecursionError):
            pass  # Summaries are optional. Process exit status is authoritative.

    def snapshot(self):
        signals = dict(progress=self.progress, queues=self.queues)
        if not self.steps and not self.workers:
            return signals
        workers = [dict(w) for w in self.workers.copy().values()]
        workers.sort(key=lambda w: re.sub(r"\d+", lambda m: m[0].zfill(12), w["worker"]))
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
