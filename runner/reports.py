"""Per-run snapshots. Only the scanner handles paths supplied by robots."""

import io
import os
import re
import shutil
import stat
import tempfile
import threading
import zipfile
from contextlib import contextmanager
from pathlib import Path

from robocorp import log

CHUNK = 256 * 1024
MAX_PREVIEW = 32 * 1024 * 1024
TEXT_PREVIEW = 64 * 1024
TEXT_SUFFIXES = {".txt", ".csv", ".tsv", ".json", ".jsonl", ".ndjson", ".log", ".xml",
                 ".md", ".yaml", ".yml", ".html", ".htm", ".run"}
MAX_ENTRIES = 50000
RESERVE = 256 * 1024 * 1024
DIRECTORY = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
RUN_FOLDERS = {"logs", "artifacts", "final"}
RUN_FILES = {"stages.log", "dashboard.html", "manifest.json"}
PRIVATE = re.compile(r"(?:work[-_]?items?|queue)(?:\.(?:db|sqlite3?)(?:-.*)?|_files)$", re.I)


@contextmanager
def directory(path):
    """Reject links in every component, including the configured output folder."""
    if not path.is_absolute() or ".." in path.parts:
        raise ValueError("Invalid output folder")
    fd = os.open("/", DIRECTORY)
    try:
        for part in path.parts[1:]:
            child = os.open(part, DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


def signature(info):
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError("Not a regular, single-link file")
    return info.st_dev, info.st_ino, info.st_ctime_ns, info.st_size


@contextmanager
def open_file(path):
    with directory(path.parent) as folder:
        fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
    with os.fdopen(fd, "rb") as stream:
        signature(os.fstat(fd))
        yield stream


class ScanError(Exception):
    """Incomplete scans cannot establish which files predate a run."""


def files(root, warnings, *, pipeline=False, live=False):
    pending = [Path()]
    remaining = MAX_ENTRIES
    while pending:
        parent = pending.pop()
        try:
            with directory(root / parent) as fd, os.scandir(fd) as entries:
                for entry in entries:
                    remaining -= 1
                    if remaining < 0:
                        raise ScanError(f"Stopped scanning after {MAX_ENTRIES:,} entries.")
                    name = entry.name
                    if pipeline and not parent.parts:
                        if live and name != "logs":
                            continue
                        if name not in RUN_FOLDERS | RUN_FILES and not name.endswith((".zip", ".tar.gz", ".tar.zst")):
                            continue
                    if PRIVATE.fullmatch(name):
                        warnings.add("Private queue files are excluded.")
                        continue
                    if "\\" in name or ":" in name or not name.isprintable():
                        warnings.add("Skipped unsafe filenames.")
                        continue
                    path = parent / name
                    try:
                        info = entry.stat(follow_symlinks=False)
                        if stat.S_ISDIR(info.st_mode):
                            pending.append(path)
                        elif not live or name.lower() == "log.html":
                            yield path, signature(info)
                    except ValueError:
                        warnings.add("Skipped links or special files.")
                    except OSError as exc:
                        raise ScanError("Could not inspect an output file.") from exc
        except FileNotFoundError:
            if parent.parts:
                raise ScanError("An output directory disappeared during capture.")
        except (OSError, ValueError) as exc:
            raise ScanError("Could not safely scan an output directory.") from exc


def event_lines(data, redactor):
    """Read standalone .robolog files with the SDK's public decoder."""
    names = {"SR": "Run", "ST": "Task", "ET": "Task", "ER": "Run", "SE": "Step",
             "STB": "Exception", "L": "Info", "C": "Console", "LH": "HTML"}
    levels = {"W": "Warning", "E": "Error", "F": "Failed"}
    lines = []
    stream = io.StringIO(data.decode("utf-8", errors="replace"))
    for event in log.iter_decoded_log_format_from_stream(stream):
        kind = event["message_type"]
        if kind not in names:
            continue
        message = event.get("message") or event.get("name") or event.get("status")
        if not isinstance(message, str) or not message.strip():
            continue
        level = levels.get(event.get("level"), names[kind])
        seconds = event.get("time_delta_in_seconds")
        stamp = f"{seconds:.3f}s" if isinstance(seconds, (float, int)) else ""
        lines.append((stamp, level, redactor.text(message.strip()) if len(message) <= 2048 else "[long entry omitted]"))
        if len(lines) >= 5000:
            lines.append(("", "Runner", "Showing the first 5,000 events."))
            break
    return lines


def order(item):
    return re.sub(r"\d+", lambda m: m[0].zfill(10), item["name"])


def diagnostic_names(items, pipeline):
    """Classify known runtime products without discarding any snapshot bytes."""
    html = {item["name"].rpartition("/")[0] for item in items if item["kind"] == "html" and item["size"]}
    root = "output" if pipeline else ""
    for item in items:
        name = item["name"]
        parent, _, leaf = name.rpartition("/")
        if parent == root and (leaf in {"stdout.log", "stderr.log", "journal.run"} or
                               re.fullmatch(r"environment_[\w-]+_freeze\.yaml", leaf)):
            yield name
        elif pipeline and (name == "stages.log" or (parent == "logs/console" and leaf.endswith(".log"))):
            yield name
        elif parent in html and re.fullmatch(r"output(?:_\d+)?\.robolog", leaf, re.I):
            yield name


class Reports:
    def __init__(self, robot, run_dir=None):
        self.run_dir = run_dir
        self.run_before = {}
        self.watch_root = None
        self.existing = set()
        root = Path(robot["path"])
        self.output = Path(robot.get("output") or root / "output")
        self.warnings = set()
        if self.output == root or ".." in self.output.parts or not self.output.is_relative_to(root):
            self.output = None
            self.warnings.add("The output folder must be inside the robot folder.")
        self.before = {}
        try:
            if self.output:
                self.before = dict(files(self.output, self.warnings))
        except ScanError as exc:
            self.output = None
            self.warnings.add(f"Output capture disabled. {exc}")
        self.items = {}
        self.diagnostics = set()
        self.store = None
        self.lock = threading.Lock()
        self.closed = False
        self.version = 0

    def watch(self, folder, run_id):
        """Only observe project-owned output. Never create a run or choose an ID."""
        try:
            if run_id and re.fullmatch(r"[\w-]{1,128}", run_id):
                directory_path = folder / run_id
                self.run_before = dict(files(directory_path, self.warnings, pipeline=True))
                self.run_dir = directory_path
            else:
                try:
                    with directory(folder) as fd:
                        self.existing = set(os.listdir(fd))
                except FileNotFoundError:
                    pass
                self.watch_root = folder
        except (ScanError, OSError, ValueError):
            self.warnings.add("Workflow files unavailable. Check the original folder.")

    def observe_run(self, line):
        if self.watch_root and not self.run_dir:
            match = re.search(r"(?:^==> \[|\brun=)([\w-]{1,128})(?:\]|\s|$)", line)
            if match and match[1] not in self.existing:
                self.run_dir = self.watch_root / match[1]

    def capture(self, *, final=True):
        warnings = set()
        if self.run_dir:
            try:
                for path, sig in files(self.run_dir, warnings, pipeline=True, live=not final):
                    if self.run_before.get(path) == sig:
                        continue
                    source = path.parts[1] if len(path.parts) > 2 and path.parts[0] == "logs" else "pipeline"
                    if source == "console" and path.suffix == ".log":
                        source = path.stem
                    self._save(self.run_dir / path, str(path), sig, source, final, warnings)
            except ScanError as exc:
                warnings.add(str(exc))
        if final and self.output:
            try:
                for path, sig in files(self.output, warnings):
                    if self.before.get(path) == sig:
                        continue
                    name = f"output/{path}" if self.run_dir else str(path)
                    self._save(self.output / path, name, sig, "pipeline" if self.run_dir else "rcc", True, warnings)
            except ScanError as exc:
                warnings.add(str(exc))
        if final:
            self.before.clear()
            self.run_before.clear()
            diagnostics = set(diagnostic_names(list(self.items.values()), self.run_dir is not None))
            with self.lock:
                self.diagnostics = diagnostics
                self.warnings.update(warnings)
                self.version += 1

    def _save(self, path, name, sig, source, final, warnings):
        existing = self.items.get(name)
        if existing and existing["signature"] == sig:
            return
        size = sig[-1]
        kind = "html" if path.name.lower() == "log.html" else "events" if path.suffix.lower() == ".robolog" else "file"
        try:
            with open_file(path) as src:
                if signature(os.fstat(src.fileno())) != sig:
                    raise OSError
                if not final:
                    src.seek(max(0, size - 512))
                    if b"</html>" not in src.read(512).lower():
                        return
                    src.seek(0)
                # The writer is the console thread. Readers use pread on duplicate
                # descriptors, so eviction cannot interrupt an active download.
                with self.lock:
                    if self.closed:
                        return
                    if self.store is None:
                        self.store = tempfile.TemporaryFile(buffering=0)
                    store = self.store
                    offset = store.tell()
                if shutil.disk_usage(tempfile.gettempdir()).free < size + RESERVE:
                    warnings.add("Some files did not fit in temporary storage. Check the original folder.")
                    return
                try:
                    remaining = size
                    while remaining:
                        chunk = src.read(min(CHUNK, remaining))
                        if not chunk or store.write(chunk) != len(chunk):
                            raise OSError
                        remaining -= len(chunk)
                    if signature(os.fstat(src.fileno())) != sig:
                        raise OSError
                except OSError:
                    store.truncate(offset)
                    store.seek(offset)
                    raise
                with self.lock:
                    index = existing["id"] if existing else len(self.items)
                    self.items[name] = dict(id=index, name=name, size=size, source=source,
                                            kind=kind, offset=offset, signature=sig)
                    self.version += 1
        except (OSError, ValueError):
            warnings.add("Some files changed or could not be copied. Check the original folder.")

    def assign_workers(self, owners):
        """Only tag already captured, unambiguous outputs. Never open a report path."""
        with self.lock:
            for path, worker in owners.items():
                item = self.items.get(path)
                if worker and item and item["source"] == "pipeline" and path.startswith(("artifacts/", "final/")):
                    self.items[path] = dict(item, source=worker)
            self.version += 1

    def summary(self):
        with self.lock:
            return dict(artifacts=len(self.items), revision=self.version,
                        results=len(self.items) - len(self.diagnostics),
                        warnings=sorted(self.warnings))

    def manifest(self):
        with self.lock:
            items = list(self.items.values())
            diagnostics = self.diagnostics
        return [dict(id=item["id"], name=item["name"], size=item["size"], source=item["source"],
                     kind=item["kind"], diagnostic=item["name"] in diagnostics,
                     text=Path(item["name"]).suffix.lower() in TEXT_SUFFIXES)
                for item in sorted(items, key=order)]

    def download(self, index=None, *, results_only=False):
        with self.lock:
            if not self.store or not self.items:
                raise IndexError
            items = list(self.items.values())
            if index is not None:
                if index < 0:
                    raise IndexError
                items = [items[index]]
            elif results_only:
                items = [item for item in items if item["name"] not in self.diagnostics]
                if not items:
                    raise IndexError
            return Download(os.dup(self.store.fileno()), items)

    def close(self):
        with self.lock:
            self.closed = True
            if self.store:
                self.store.close()
                self.store = None


class Download:
    def __init__(self, fd, items):
        self.file = os.fdopen(fd, "rb")
        self.items = items

    def preview_text(self):
        item, = self.items
        if Path(item["name"]).suffix.lower() not in TEXT_SUFFIXES:
            raise ValueError
        data = os.pread(self.file.fileno(), min(TEXT_PREVIEW, item["size"]), item["offset"])
        if b"\0" in data:
            raise ValueError
        # Some RCC environments cannot load the optional utf-8-sig codec.
        content = data.removeprefix(b"\xef\xbb\xbf").decode("utf-8", errors="replace")
        return dict(content=content, truncated=item["size"] > len(data))

    def chunks(self, item):
        offset, size = item["offset"], item["size"]
        while size:
            data = os.pread(self.file.fileno(), min(CHUNK, size), offset)
            if not data:
                raise OSError("Incomplete snapshot")
            yield data
            offset += len(data)
            size -= len(data)

    def stream(self, archive):
        with self.file:
            if not archive:
                yield from self.chunks(self.items[0])
                return
            # A non-seekable sink lets zipfile emit data descriptors, including
            # ZIP64, without building a second copy of all the output on disk.
            sink = ZipBuffer()
            with zipfile.ZipFile(sink, "w") as bundle:
                for item in self.items:
                    info = zipfile.ZipInfo(item["name"])
                    info.file_size = item["size"]
                    with bundle.open(info, "w") as target:
                        for chunk in self.chunks(item):
                            target.write(chunk)
                            yield sink.take()
                    yield sink.take()
            yield sink.take()


class ZipBuffer:
    def __init__(self):
        self.buffer = bytearray()

    def write(self, data):
        self.buffer.extend(data)
        return len(data)

    def flush(self):
        pass

    def take(self):
        result = bytes(self.buffer)
        self.buffer.clear()
        return result
