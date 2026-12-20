"""Per-user library. Import source into private directories, never over a checkout."""

import fcntl
import hashlib
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path

from runner import HOME, catalog


def data_dir():
    base = os.getenv("XDG_DATA_HOME") or Path.home() / ".local/share"
    return Path(base).expanduser().resolve() / "robot-runner"


def github(source, ref):
    match = re.fullmatch(r"(?:https://github\.com/)?([\w-]+/[\w.-]+?)(?:\.git)?/?", source, re.ASCII)
    if not match or match[1].split("/")[1] in (".", ".."):
        raise ValueError("Use owner/repository or a GitHub HTTPS URL without credentials.")
    if ref and (not re.fullmatch(r"[\w][\w./-]*", ref, re.ASCII) or ".." in ref):
        raise ValueError("Check the branch, tag or commit.")
    return match[1]


def run_import(command):
    try:
        return subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, timeout=180,
                              env={**os.environ, "GIT_TERMINAL_PROMPT": "0"})
    except subprocess.TimeoutExpired as exc:
        raise ValueError("Import timed out after three minutes. Check the source and retry.") from exc


def pull(repo, ref, stage):
    base = "https://github.com/" + repo
    # Give RCC a direct archive URL so it cannot silently substitute another branch.
    dest = stage / "archive"
    result = run_import([os.getenv("RCC") or "rcc", "pull", "--directory", str(dest),
                         f"{base}/archive/{ref or 'HEAD'}.zip"])
    if result.returncode == 0:
        return dest
    # RCC 18.20.2 can reject GitHub's top-level ZIP prefix while flattening it.
    # Git also supports private repositories through the user's credential helper.
    dest = stage / "checkout"
    remote = base + ".git"
    if ref and re.fullmatch(r"[a-fA-F0-9]{40}", ref):
        commands = [["git", "init", "-q", str(dest)],
                    ["git", "-C", str(dest), "fetch", "--depth=1", remote, ref],
                    ["git", "-C", str(dest), "checkout", "--detach", "FETCH_HEAD"]]
    else:
        branch = ["--branch", ref] if ref else []
        commands = [["git", "clone", "--depth=1", *branch, "--", remote, str(dest)]]
    for command in commands:
        if run_import(command).returncode:
            raise ValueError("Couldn't pull the repository. Check Git access, name and revision.")
    return dest


class Library:
    def __init__(self, home=None):
        self.home = home or data_dir()
        self.home.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.file = self.home / "library.json"
        self.update()

    def import_robot(self, kind, source, ref="", filename="", destination=""):
        folder = Path(destination.strip() or self.current["destination"]).expanduser()
        if not folder.is_absolute():
            raise ValueError("Use an absolute download folder or a path starting with ~/.")
        folder = folder.resolve()
        if kind == "github":
            repo = github(source, ref)
            name = repo.split("/")[1]
            identity = f"github:{repo.lower()}@{ref}"
        else:
            bundle = Path(source).expanduser().resolve()
            if not bundle.is_file():
                raise ValueError("Choose an existing RCC bundle file.")
            name = Path(filename or bundle.name).stem
            with bundle.open("rb") as stream:
                identity = "bundle:" + hashlib.file_digest(stream, "sha256").hexdigest()
        name = re.sub(r"[^\w.-]", "-", name).strip(".")[:100] or "robot"
        key = hashlib.sha256(identity.encode()).hexdigest()[:24]
        for path, previous in self.imports.items():
            saved = Path(path)
            if (previous == key and saved.parent == folder and saved.is_dir()
                    and not saved.is_symlink()):
                return self.update("add", path, kind, ref, key)
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        # Keep staging on the destination filesystem, including external drives.
        with tempfile.TemporaryDirectory(dir=folder, prefix=".runner-") as tmp:
            stage = Path(tmp)
            if kind == "github":
                project = pull(repo, ref, stage)
            else:
                project = stage / "project"
                result = run_import([os.getenv("RCC") or "rcc", "robot", "unpack",
                                     "--bundle", str(bundle), "--output", str(project)])
                if result.returncode:
                    raise ValueError("RCC couldn't unpack this file. Choose a bundle made with rcc robot bundle.")
            if not catalog(project)["robots"]:
                raise ValueError("No runnable robot.yaml found in the project or its immediate folders.")
            target = folder / name
            if os.path.lexists(target):
                target = folder / f"{name}-{key[:8]}"
            if os.path.lexists(target):
                raise ValueError(f"Folder already exists. Choose another destination or add {target} locally.")
            project.rename(target)
        return self.update("add", str(target), kind, ref, key)

    def update(self, action="refresh", path="", kind="local", ref="", import_key=None):
        # Serialize only catalog changes, never a network pull or an active task.
        with (self.home / "library.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            state = json.loads(self.file.read_text()) if self.file.exists() else {"sources": {}, "hidden": []}
            sources = state["sources"]
            hidden = set(state["hidden"])
            save = "version" not in state
            if save:
                # The original format inserted a default folder before any user additions.
                first = next(iter(sources), None)
                parent = HOME.parent
                defaults = {HOME, parent / "robots", parent / "fetch-repos-bot"}
                if parent.name == "robots":
                    defaults.add(parent)
                if first and Path(first) in defaults and sources[first]["kind"] == "local":
                    del sources[first]
                state["version"] = 1
            if action == "add":
                if not path.strip():
                    raise ValueError("Enter a robot folder.")
                path = str(Path(path).expanduser().resolve())
                try:
                    added = catalog(path)
                except (OSError, RuntimeError) as exc:
                    raise ValueError("Cannot read that folder.") from exc
                if not added["robots"]:
                    raise ValueError("No runnable robot.yaml found here or one folder down.")
                if import_key:
                    state["destination"] = str(Path(path).parent)
                    state.setdefault("imports", {})[path] = import_key
                sources.setdefault(path, {"kind": kind, "ref": ref})
                hidden.difference_update(r["path"] for r in added["robots"])
            elif action == "remove":
                hidden.add(path)
            robots, skipped = {}, []
            for root, meta in list(sources.items()):
                try:
                    found = added if action == "add" and root == path else catalog(root)
                except (OSError, RuntimeError, ValueError):
                    skipped.append(root)
                    continue
                skipped.extend(found["skipped"])
                for item in found["robots"]:
                    robots[item["path"]] = {**item, **meta}
                if action == "remove" and found["robots"] and all(
                        r["path"] in hidden for r in found["robots"]):
                    del sources[root]
            state["hidden"] = sorted(hidden)
            if save or action in ("add", "remove"):
                with tempfile.NamedTemporaryFile("w", dir=self.home, delete=False) as out:
                    json.dump(state, out)
                os.replace(out.name, self.file)
            self.imports = state.get("imports", {})
            self.current = dict(destination=state.get("destination", str(Path.home() / "robots")),
                                skipped=skipped,
                                robots=[r for p, r in robots.items() if p not in hidden])
            return self.current
