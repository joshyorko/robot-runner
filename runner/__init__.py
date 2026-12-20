"""Local RCC library. Reading a manifest never imports the target robot."""

import os
import subprocess
import threading
import uuid
from pathlib import Path

import yaml

from runner import archives
from runner.console import Console
from runner.processes import stop_group
from runner.reports import Reports

HOME = Path(__file__).resolve().parent.parent


def catalog(folder):
    root = Path(folder).expanduser().resolve()
    if not root.is_dir():
        raise ValueError("Choose an existing local folder.")
    robots, skipped = [], []
    children = sorted(p for p in root.iterdir() if not p.name.startswith(".")
                      and not p.is_symlink() and p.is_dir())
    paths = [root, *children]
    for path in dict.fromkeys(paths):
        manifest = path / "robot.yaml"
        try:
            if path == HOME or not manifest.is_file() or manifest.is_symlink():
                continue
            if manifest.stat().st_size > 1024 * 1024:
                raise ValueError
            data = yaml.safe_load(manifest.read_text(encoding="utf-8"))
            if not isinstance(data, dict):
                raise ValueError
            groups = {}
            for key in ("tasks", "devTasks"):
                entries = data.get(key, {})
                if not isinstance(entries, dict) or not all(isinstance(k, str) and k.strip() for k in entries):
                    raise ValueError
                groups[key] = list(entries)
            if not any(groups.values()):
                raise ValueError
            outputs = data.get("artifactsDir")
            if isinstance(outputs, str) and outputs and "\0" not in outputs:
                groups["output"] = str(path / outputs)
            robots.append(dict(name=path.name, path=str(path), guided=archives.supported(path, groups["tasks"]), **groups))
        except (OSError, ValueError, yaml.YAMLError, RecursionError):
            skipped.append(path.name)
    return dict(folder=str(root), robots=robots, skipped=skipped)


def launch(robot, group, task, *, org="", run_id=None):
    if group not in ("tasks", "devTasks") or task not in robot[group]:
        raise ValueError("Choose a listed task.")
    root = Path(robot["path"])
    command = [os.getenv("RCC") or "rcc", "run", "-s", "robot-runner-target", "-r", str(root / "robot.yaml")]
    if group == "devTasks":
        command.append("--dev")
    command.extend(["-t", task, "--silent"])
    env = {**os.environ, "PYTHONUNBUFFERED": "1"}
    if robot["guided"]:
        env["FRB_LIVE_CONSOLE"] = "1"
    if run_id:
        env["FRB_RUN_ID"] = run_id
    if org:
        env.pop("FRB_INPUT_FILE", None)
        env["FRB_ORG"] = org
    return subprocess.Popen(command, cwd=root, start_new_session=True, stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            env=env)


class Session:
    """One active launch across browser tabs. Called from the app event loop."""

    def __init__(self):
        self.output = None
        self.process = None
        self.pipeline = None
        self.title = ""
        self.stopped = False
        self.console = None
        self.run_ids = {}
        self.stopping = threading.Lock()

    def status(self):
        if self.pipeline:
            snap = self.pipeline.snapshot()
            report = snap["report"] or {}
            return dict(title=self.title, run=self.console.id if self.console else "", active=not snap["finished"], stage=snap["stage"],
                        total=snap["total"], done=snap["finished_items"], workers=snap["workers"],
                        durations=snap.get("durations", {}), stage_results=snap.get("stage_results", {}),
                        verdict=report.get("verdict"), counts=report.get("counts"),
                        jatt=snap.get("jatt", False), capsule=snap.get("capsule"), jatt_error=snap.get("jatt_error", False),
                        archive_error=bool(report.get("final_archive", {}).get("error")),
                        failed=bool(snap["error"]),
                        stopped=snap["cancelled"], path=snap["run_dir"],
                        zip=snap.get("zip"))
        if self.process:
            code = self.process.poll()
            return dict(title=self.title, run=self.console.id, active=code is None or self.stopping.locked(),
                        code=code, stopped=self.stopped,
                        output=self.output if code is not None and self.output and Path(self.output).is_dir() else None)
        return {}

    def start(self, robot, group, task="", org="", workers=4, *, jatt=False, reports=None):
        if self.status().get("active"):
            raise ValueError("A run is already active.")
        if jatt and (group != "pipeline" or "JATT" not in robot["tasks"]):
            raise ValueError("Choose a Fetch Repos pipeline with JATT support.")
        if robot["guided"] and group == "tasks" and task == "JATT":
            raise ValueError("Select Create JATT capsule and run the pipeline.")
        console = Console()
        console.reports = reports or Reports(robot)
        if group == "pipeline":
            if not robot["guided"] or not 1 <= workers <= 16:
                raise ValueError("Choose Fetch Repos and between 1 and 16 workers.")
            pipeline = archives.Pipeline(Path(robot["path"]))
            console.reports.run_dir = pipeline.run_dir
            self.run_ids[robot["path"]] = pipeline.start(org, workers, jatt=jatt).run_id
            self.pipeline, self.process = pipeline, None
            self.title = f"Archive · {org}" + (" + JATT" if jatt else "")
            console.observe = pipeline.observe
            console.follow(console.pipeline, pipeline)
        else:
            run_id = None
            producer = robot["guided"] and group == "tasks" and task == "Producer"
            if producer:
                if org and not archives.ORG_RE.fullmatch(org):
                    raise ValueError("Enter a GitHub user or organization.")
                run_id = os.getenv("FRB_RUN_ID") or f"run-{uuid.uuid4().hex}"
            elif robot["guided"] and task in {"QueueStatus", "Consumer", "Reporter", "Dashboard", "InspectQueue"}:
                run_id = self.run_ids.get(robot["path"])
            self.process = launch(robot, group, task, org=org if producer else "", run_id=run_id)
            if producer:
                self.run_ids[robot["path"]] = run_id
            self.output = str(console.reports.output) if console.reports.output else None
            self.pipeline, self.stopped = None, False
            self.title = f"{robot['name']} · {task}"
            console.follow(console.process, self.process)
        self.console = console
        return self.status()

    def stop(self, run=None):
        if run is not None and (not self.console or run != self.console.id):
            raise ValueError("This run has ended. Refresh to see the current run.")
        if not self.status().get("active"):
            return
        if self.pipeline:
            self.pipeline.cancel()
        elif self.stopping.acquire(blocking=False):
            try:
                if self.process.poll() is None:
                    self.stopped = True
                    stop_group(self.process)
            finally:
                self.stopping.release()
