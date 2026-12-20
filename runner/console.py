"""One bounded, read-only output stream per launch, shared by all browser tabs."""

import os
import re
import threading
import time
from collections import deque
from uuid import uuid4

from actions.robot_utils import Redactor
from runner.reports import directory, open_file
from runner.live import LiveLog

LIMIT = 512
MAX_LINE = 2048
_ANSI = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]|[\x00-\x08\x0b-\x1f\x7f]")
_SECRET = re.compile(r"token|password|passwd|secret|api_?key|authorization|credential", re.I)
_ACTOR = re.compile(r"\[((?:worker|consumer)[-_ ]?\d{1,8})\] ", re.I)


class Console:
    def __init__(self):
        self.id = uuid4().hex
        self.started = time.time()
        self.finished = None
        self.lines = deque(maxlen=LIMIT)
        self.lock = threading.Lock()
        self.closed = False
        self.observe = None
        self.workflow = None
        self.reports = None
        self.redactor = Redactor(
            literals=[v for k, v in os.environ.items() if _SECRET.search(k) and len(v) >= 4],
            patterns=[
                r"(?i)\b(?:authorization|cookie|[\w-]*(?:token|secret|password|passwd|api[-_]?key))[\"']?\s*[:=]\s*.+",
                r"(?i)\b(?:bearer|basic)\s+\S+|https?://[^/\s]+@",
                r"\b(?:gh[pousr]_|github_pat_)[\w-]+",
            ],
        )

        self.live = LiveLog(self.redactor, self.position)
        self.send_errors = 0

    def position(self):
        with self.lock:
            return self.lines[-1][0] if self.lines else 0

    def write(self, source, data):
        line = _ANSI.sub("", data.decode(errors="replace")).rstrip()
        if "ROBOCORP_TASKS_LOG_LISTENER_PORT" in line:
            line, errors = re.subn(r"Error sending data to ROBOCORP_TASKS_LOG_LISTENER_PORT \(\d+\)\.", "", line)
            if errors:
                with self.lock:
                    self.send_errors += errors
                line = line.rstrip()
        if line:
            message = self.redactor.text(line) if len(data) <= MAX_LINE else "[long line omitted]"
            if self.reports and source in {"rcc", "pipeline"}:
                self.reports.observe_run(message)
            if self.workflow and source in {"rcc", "pipeline"} and _ACTOR.match(message):
                # Two subprocesses can write both prefixes before either writes a newline.
                actors = list(_ACTOR.finditer(message))
                for i, actor in enumerate(actors):
                    end = actors[i+1].start() if i+1 < len(actors) else len(message)
                    self._append(actor[1], message[actor.start():end].rstrip())
            else:
                self._append(source, message)

    def _append(self, source, message):
        if self.observe:
            self.observe(source, message)
        with self.lock:
            seq = self.lines[-1][0] + 1 if self.lines else 1
            self.lines.append((seq, time.strftime("%H:%M:%S"), source, message))

    def after(self, cursor):
        with self.lock:
            if not self.lines or self.lines[-1][0] <= cursor:
                return []
            return [line for line in self.lines if line[0] > cursor]

    def follow(self, target, arg):
        def drain():
            try:
                target(arg)
            except OSError:
                self.write("runner", b"Could not read further output.")
            finally:
                self.live.close()
                self.observe = None
                self.finished = time.time()
                try:
                    if self.reports:
                        self.reports.capture()
                    if self.workflow:
                        self.workflow.finish(self.reports)
                except (OSError, ValueError):
                    self.write("runner", b"Could not finish collecting artifacts.")
                finally:
                    self.closed = True

        threading.Thread(target=drain, daemon=True).start()

    def process(self, proc):
        watcher = None
        if self.workflow and (self.reports.run_dir or self.reports.watch_root):
            drained = threading.Event()
            watcher = threading.Thread(target=self.pipeline, args=(drained.is_set,), daemon=True)
            watcher.start()
        try:
            self.pipe(proc.stdout)
        finally:
            # A task may close stdout before writing its report.
            proc.wait()
            if watcher:
                drained.set()
                watcher.join()

    def pipe(self, output):
        with output:
            while line := output.readline(MAX_LINE + 1):
                self.write("pipeline" if self.workflow and self.workflow.launcher else "rcc", line)
                while line and not line.endswith(b"\n"):
                    line = output.readline(65536)

    def pipeline(self, finished):
        # Pipeline files are append-only. Retain partial lines until a newline or exit.
        while not self.reports.run_dir:
            if finished() and not self.reports.run_dir:
                return
            time.sleep(0.1)
        root = self.reports.run_dir
        offsets = {root / path: sig[-1] for path, sig in self.reports.run_before.items()}
        partial = {}
        next_capture = 0
        while True:
            final = finished()
            console_dir = root / "logs/console"
            files = []
            try:
                with directory(console_dir) as fd:
                    files.extend(console_dir / name for name in sorted(os.listdir(fd)) if name.endswith(".log"))
            except (OSError, ValueError):
                pass
            for path in files:
                source = path.stem
                offset = offsets.get(path, 0)
                try:
                    with open_file(path) as stream:
                        if os.fstat(stream.fileno()).st_size < offset:
                            offset = 0
                        stream.seek(offset)
                        while chunk := stream.read(65536):
                            parts = chunk.split(b"\n")
                            parts[0] = partial.pop(path, b"") + parts[0]
                            partial[path] = parts.pop()[:MAX_LINE + 1]
                            for line in parts:
                                self.write(source, line)
                        offsets[path] = stream.tell()
                except (OSError, ValueError):
                    if final:
                        self.write("runner", b"Could not read a pipeline console file.")
                    continue
                if final:
                    self.write(source, partial.pop(path, b""))
            if final:
                return
            if self.reports and time.monotonic() >= next_capture:
                self.reports.capture(final=False)
                next_capture = time.monotonic() + 1
            time.sleep(0.12)
