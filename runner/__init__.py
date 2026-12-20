"""Local RCC library. Reading a manifest never imports the target robot."""

import os
import json
import subprocess
import re
import threading
from pathlib import Path

import yaml

from runner.discovery import discover, read
from runner.workflow import Workflow
from runner.console import Console
from runner.live import PORT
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
            raw = manifest.read_text(encoding="utf-8")
            data = yaml.safe_load(raw)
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
            robots.append(dict(name=path.name, path=str(path), **groups, **discover(path, data, raw)))
        except (OSError, ValueError, yaml.YAMLError, RecursionError):
            skipped.append(path.name)
    return dict(folder=str(root), robots=robots, skipped=skipped)


def launch(robot, group, task, *, env, environment=""):
    root = Path(robot["path"])
    if group == "workflows":
        if not read(root, task):
            raise ValueError("Refresh the library to check this workflow.")
        command = ["bash", "--", task]
    else:
        command = [os.getenv("RCC") or "rcc", "run", "-s", "robot-runner-target", "-r", str(root / "robot.yaml")]
        if group == "devTasks":
            command.append("--dev")
        if environment:
            command.extend(["-e", str(root / environment)])
        command.extend(["-t", task, "--silent"])
    return subprocess.Popen(command, cwd=root, start_new_session=True, stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env)


def parameters(choice, inputs):
    if inputs.keys() - set(choice["fields"]):
        raise ValueError("Choose a listed input.")
    env = {**os.environ, "PYTHONUNBUFFERED": "1"}
    for name, value in inputs.items():
        if not value or len(value) > 1024 or not value.isprintable():
            raise ValueError("Check the task inputs.")
        if name.endswith(("MAX_WORKERS", "WORKER_COUNT")) and not re.fullmatch(r"(?:[1-9]|1[0-6])", value):
            raise ValueError("Choose between 1 and 16 workers.")
        if name.endswith("RUN_ID") and not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value):
            raise ValueError("Use a plain run identifier.")
        env[name] = value
    return env


class Session:
    """One active launch across browser tabs. Called from the app event loop."""

    def __init__(self):
        self.process = None
        self.workflow = None
        self.title = ""
        self.task = ""
        self.stopped = False
        self.console = None
        self.stopping = threading.Lock()

    def status(self):
        if not self.process:
            return {}
        code = self.process.poll()
        reports = self.console.reports
        output = reports.output
        state = dict(title=self.title, task=self.task, run=self.console.id, active=code is None or self.stopping.locked(),
                     code=code, stopped=self.stopped, path=str(reports.run_dir) if reports.run_dir else None,
                     output=str(output) if code is not None and output and output.is_dir() else None)
        if self.workflow:
            state.update(self.workflow.snapshot())
        return state

    def start(self, robot, group, task="", *, inputs=None, environment="", reports=None):
        if self.status().get("active"):
            raise ValueError("A run is already active.")
        choice = next((c for c in robot["choices"] if (c["group"], c["task"]) == (group, task)), None)
        if not choice:
            raise ValueError("Choose a listed task or workflow.")
        root = Path(robot["path"])
        configured = {}
        if environment:
            if group == "workflows" or environment not in robot["environments"]:
                raise ValueError("Choose a listed work-item environment.")
            configured = json.loads(read(root, environment))
            if not isinstance(configured, dict):
                raise ValueError("Choose a valid work-item environment.")
        env = parameters(choice, inputs or {})
        console = Console()
        console.reports = reports or Reports(robot)
        scope = choice.get("scope")
        if scope:
            state = root / (env.get(scope["state"]) or scope["folder"])
            if ".." not in state.parts and state.is_relative_to(root):
                console.reports.watch(state / "runs", env.get(scope["run"]))
        workflow = Workflow(choice)
        if PORT not in configured:
            console.live.start(env)
        try:
            proc = launch(robot, group, task, env=env, environment=environment)
        except BaseException:
            console.live.close()
            raise
        self.process, self.console, self.workflow = proc, console, workflow
        self.stopped = False
        self.task = task
        self.title = f"{robot['name']} · {task}"
        console.workflow = workflow
        console.observe = workflow.observe
        try:
            console.follow(console.process, proc)
        except RuntimeError:
            console.live.close()
            stop_group(proc)
            console.closed = True
            raise
        return self.status()

    def stop(self, run=None):
        if run is not None and (not self.console or run != self.console.id):
            raise ValueError("This run has ended. Refresh to see the current run.")
        if not self.status().get("active"):
            return
        if self.stopping.acquire(blocking=False):
            try:
                if self.process.poll() is None:
                    self.stopped = True
                    stop_group(self.process)
            finally:
                self.console.live.close()
                self.stopping.release()
