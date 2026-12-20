"""Local RCC library. Reading a manifest never imports the target robot."""

import os
import signal
import subprocess
import uuid
from pathlib import Path

import yaml

from runner import archives
from runner.console import Console

HOME = Path(__file__).resolve().parent.parent


def default_folder():
    if os.getenv("ROBOT_FOLDER"):
        return os.environ["ROBOT_FOLDER"]
    parent = HOME.parent
    if parent.name == "robots":
        return parent
    if (parent / "robots").is_dir():
        return parent / "robots"
    if (parent / "fetch-repos-bot" / "robot.yaml").is_file():
        return parent / "fetch-repos-bot"
    return HOME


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
        self.process = None
        self.pipeline = None
        self.title = ""
        self.stopped = False
        self.console = None
        self.run_ids = {}

    def status(self):
        if self.pipeline:
            snap = self.pipeline.snapshot()
            report = snap["report"] or {}
            return dict(title=self.title, active=not snap["finished"], stage=snap["stage"],
                        total=snap["total"], done=snap["finished_items"], workers=snap["workers"],
                        verdict=report.get("verdict"), counts=report.get("counts"),
                        archive_error=bool(report.get("final_archive", {}).get("error")),
                        failed=bool(snap["error"]),
                        stopped=snap["cancelled"], path=snap["run_dir"])
        if self.process:
            code = self.process.poll()
            return dict(title=self.title, active=code is None, code=code, stopped=self.stopped)
        return {}

    def start(self, robot, group, task="", org="", workers=4):
        if self.status().get("active"):
            raise ValueError("A run is already active.")
        console = Console()
        if group == "pipeline":
            if not robot["guided"] or not 1 <= workers <= 16:
                raise ValueError("Choose Fetch Repos and between 1 and 16 workers.")
            pipeline = archives.Pipeline(Path(robot["path"]))
            self.run_ids[robot["path"]] = pipeline.start(org, workers).run_id
            self.pipeline, self.process = pipeline, None
            self.title = f"Archive · {org}"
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
            self.pipeline, self.stopped = None, False
            self.title = f"{robot['name']} · {task}"
            console.follow(console.pipe, self.process.stdout)
        self.console = console
        return self.status()

    def stop(self):
        if not self.status().get("active"):
            return
        if self.pipeline:
            self.pipeline.cancel()
        else:
            self.stopped = True
            try:
                os.killpg(self.process.pid, signal.SIGTERM)
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(self.process.pid, signal.SIGKILL)
                self.process.wait()
            except ProcessLookupError:
                pass
