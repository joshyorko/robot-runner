"""Receive Robocorp Tasks' optional log stream for one launch, on loopback only."""

import hashlib
import json
import re
import secrets
import socket
import threading
import time
from collections import deque

from robocorp import log

from runner.workflow import TRACKER, WORKER

PORT = "ROBOCORP_TASKS_LOG_LISTENER_PORT"
MAX_CLIENTS = 24
MAX_ENTRIES = 16384
MAX_LINE = 256 * 1024
MAX_MEMO = 2 * 1024 * 1024
MAX_EVENTS = 512
LEVELS = {"D": "Debug", "I": "Info", "W": "Warning", "E": "Error", "F": "Failure"}
LABEL = re.compile(r"[A-Za-z_][A-Za-z0-9_.-]{0,63}")
CLAIM = re.compile(r"WorkItemClaim\(item_id='([\w.-]+)', owner_id='([\w.-]+)', epoch=(\d{1,12})\)")


class Lines:
    """Frame one socket. Keep reading through oversized, damaged or unknown records."""

    TYPES = {b"M", b"P", b"SR", b"ST", b"ET", b"ER", b"L", b"SE", b"STB"}
    LOCATION_FIELDS = {"SE": 0, "ST": 0, "L": 2}
    CONSTANTS = {'"METHOD"', '"GENERATOR"', '"UNTRACKED_GENERATOR"', '"PASS"', '"FAIL"', '"ERROR"', '"SKIP"'}

    def __init__(self, connection, skipped):
        self.connection = connection
        self.skipped = skipped
        self.records = self._records()
        self.memos = {}
        self.size = 0
        self.finished = False

    def _records(self):
        pending = bytearray()
        discard = False
        while chunk := self.connection.recv(65536):
            for part in chunk.splitlines(keepends=True):
                complete = part.endswith(b"\n")
                if not discard:
                    if len(pending) + len(part) > MAX_LINE:
                        self.skipped()
                        discard = True
                        pending.clear()
                    else:
                        pending.extend(part)
                if not complete:
                    continue
                if discard:
                    discard = False
                    continue
                line = bytes(pending).strip()
                pending.clear()
                kind, _, message = line.partition(b" ")
                if kind in self.TYPES and message:
                    try:
                        yield line.decode("utf-8")
                    except UnicodeDecodeError:
                        self.skipped()
                elif line and kind not in {b"V", b"I", b"ID", b"T", b"C", b"LH", b"EE",
                        b"AS", b"EA", b"R", b"YS", b"YFS", b"YR", b"YFR", b"S", b"TBE",
                        b"TBV", b"ETB", b"SPS", b"EPS", b"STD", b"ETD", b"RR", b"RT",
                        b"RE", b"RTB", b"RYR", b"RYFR", b"RPS", b"RTD"}:
                    self.skipped()
        if pending:
            self.skipped()

    def _compact(self):
        # Locations (P) reference four strings (M). Retain each complete group
        # together, ahead of ephemeral argument values. Replay strings first.
        keep = {}
        size = 0

        def retain(keys):
            nonlocal size
            additions = {k: self.memos[k] for k in keys if k not in keep}
            cost = sum(map(len, additions.values()))
            if len(keep) + len(additions) <= MAX_ENTRIES//2 and size + cost <= MAX_MEMO//2:
                keep.update(additions)
                size += cost

        for key, line in self.memos.items():
            if key.startswith("M ") and line.partition(":")[2] in self.CONSTANTS:
                retain([key])
        for key in reversed(self.memos):
            if key.startswith("P "):
                refs = self.memos[key].partition(":")[2].split("|")[:4]
                retain([key, *("M " + ref for ref in refs)])
        for key in reversed(self.memos):
            if len(keep) >= MAX_ENTRIES//2:
                break
            if key.startswith("M "):
                retain([key])
        self.memos = {key: line for key, line in self.memos.items() if key in keep}
        self.size = size

    def readlines(self):
        for kind in ("M", "P"):
            for key, line in self.memos.items():
                if key[0] == kind:
                    yield line
        definitions = 0
        for line in self.records:
            if line.startswith(("M ", "P ")):
                key, sep, value = line.partition(":")
                if not sep or not value or len(key) > 80:
                    self.skipped()
                    continue
                if key.startswith("P "):
                    refs = value.split("|")
                    if (len(refs) != 5 or not re.fullmatch(r"-?\d{1,12}", refs[-1])
                            or any("M " + ref not in self.memos for ref in refs[:4])):
                        self.skipped()
                        self.size -= len(self.memos.pop(key, ""))
                        continue
                elif len(value) > 8192:
                    line = key + ':""'
                else:
                    try:
                        decoded = json.loads(value)
                        if decoded is not None and not isinstance(decoded, str):
                            raise ValueError
                    except (ValueError, RecursionError):
                        self.skipped()
                        line = key + ':""'
                self.size += len(line) - len(self.memos.get(key, ""))
                self.memos[key] = line
                definitions += 1
                if self.size >= MAX_MEMO or len(self.memos) >= MAX_ENTRIES or definitions > MAX_ENTRIES:
                    self._compact()
                    return
            else:
                kind, _, message = line.partition(" ")
                field = self.LOCATION_FIELDS.get(kind)
                if field is not None:
                    parts = message.split("|", field + 1)
                    if len(parts) <= field or "P " + parts[field] not in self.memos:
                        self.skipped()
                        continue
            yield line
        self.finished = True

    def events(self):
        while not self.finished:
            yield from log.iter_decoded_log_format_from_stream(self)


def unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Conflicting metadata")
    return result


def identifiers(message):
    """Accept only explicit, same-record references. Never carry a claim to the next event."""
    if len(message) > 4096:
        return {}
    prefix = re.match(r"^\[((?:worker|consumer)[-_ ]?\d{1,8})\] ", message, re.I)
    if prefix:
        message = message[prefix.end():]
    if message.startswith("{"):
        try:
            fields = json.loads(message, object_pairs_hook=unique)
        except (ValueError, RecursionError):
            return {}
    elif match := CLAIM.fullmatch(message):
        fields = dict(zip(("item_id", "owner_id", "epoch"), match.groups()))
    elif match := re.fullmatch(r"Reserved work item ([\w.-]+) from queue ([\w.-]+)", message):
        fields = dict(item_id=match[1], queue_name=match[2])
    else:
        fields = {}
    if prefix:
        if fields.get("worker_id", prefix[1]) != prefix[1]:
            return {}
        fields["worker_id"] = prefix[1]
    result = {}
    for key, aliases in (
        ("worker", ("worker_id",)), ("launch", ("launch_id",)), ("queue", ("queue_name", "queue_id")),
        ("item", ("item_id",)), ("owner", ("owner_id", "claim_owner")),
        ("epoch", ("epoch", "claim_epoch")), ("attempt", ("attempt_id",)),
    ):
        values = [fields[a] for a in aliases if a in fields]
        if not values:
            continue
        if len(values) != 1 or type(values[0]) not in (str, int):
            return {}
        value = str(values[0])
        if not re.fullmatch(r"[\w.:/-]{1,128}", value):
            return {}
        if key == "epoch" and not re.fullmatch(r"[1-9]\d{0,11}", value):
            return {}
        result[key] = value
    return result


class LiveLog:
    def __init__(self, redactor, position=lambda: 0):
        self.position = position
        self.redactor = redactor
        self.key = secrets.token_bytes(16)
        self.events = deque(maxlen=MAX_EVENTS)
        self.lock = threading.Lock()
        self.server = None
        self.acceptor = None
        self.clients = {}
        self.closing = False
        self.limited = False

    def start(self, env):
        if PORT in env:
            return
        try:
            self.server = socket.socket()
            self.server.bind(("127.0.0.1", 0))
            self.server.listen(MAX_CLIENTS)
            self.server.settimeout(0.1)
            self.acceptor = threading.Thread(target=self._accept, daemon=True)
            self.acceptor.start()
            env[PORT] = str(self.server.getsockname()[1])
        except (OSError, RuntimeError):
            if self.server:
                self.server.close()
            self.server = None

    def _accept(self):
        while not self.closing:
            try:
                client, _ = self.server.accept()
            except TimeoutError:
                continue
            except OSError:
                break
            with self.lock:
                if self.closing or len(self.clients) >= MAX_CLIENTS:
                    client.close()
                    self.limited = True
                    continue
                thread = threading.Thread(target=self._receive, args=(client,), daemon=True)
                self.clients[client] = thread
                try:
                    thread.start()
                except RuntimeError:
                    self.clients.pop(client)
                    client.close()
                    self.limited = True

    def skipped(self):
        self.limited = True

    def _receive(self, client):
        try:
            with client:
                try:
                    self.decode(Lines(client, self.skipped))
                except Exception:
                    # The SDK sender logs send failures through this same stream.
                    # Never let a decoder failure cause a worker-side error loop.
                    self.skipped()
                    while not self.closing and client.recv(65536):
                        pass
        except OSError:
            if not self.closing:
                self.skipped()
        finally:
            with self.lock:
                self.clients.pop(client, None)

    def close(self):
        with self.lock:
            if self.closing or not self.server:
                return
            self.closing = True
            self.server.close()
            pending = self.clients.copy()
        self.acceptor.join(0.2)
        deadline = time.monotonic() + 0.25
        for client, thread in pending.items():
            thread.join(max(0, deadline - time.monotonic()))
            if thread.is_alive():
                try:
                    client.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
        for thread in pending.values():
            thread.join(0.1)

    def after(self, cursor):
        with self.lock:
            return [event for event in self.events if event["seq"] > cursor]

    def _reference(self, key, value):
        if key == "worker" and WORKER.fullmatch(value) and len(value) <= 16:
            return value
        if key == "epoch":
            return value
        # Keep equality within a run without retaining raw item/owner/queue identifiers.
        return hashlib.blake2s(value.encode(), key=self.key, digest_size=6).hexdigest()

    def decode(self, stream):
        task = run = ""
        previous = None
        decoded = stream.events() if isinstance(stream, Lines) else log.iter_decoded_log_format_from_stream(stream)
        for event in decoded:
            kind = event["message_type"]
            if "error" in event:
                self.limited = True
                continue
            refs = {}
            if kind == "SR":
                name = str(event.get("name", "")).partition(" - ")[0]
                run = self.redactor.text(name) if LABEL.fullmatch(name) else ""
                task = ""
                label = "Run started"
            elif kind == "ST":
                name = str(event.get("name", ""))
                if name in ("Collect tasks", "Teardown tasks") and event.get("libname") in ("setup", "teardown"):
                    task = ""
                    continue
                task = self.redactor.text(name) if LABEL.fullmatch(name) else ""
                label = "Task started"
            elif kind in ("ET", "ER"):
                if kind == "ET" and not task:
                    continue
                label = "Task ended" if kind == "ET" else "Run ended"
                status = event.get("status")
                if status in ("PASS", "FAIL", "ERROR", "SKIP"):
                    label += " · " + status
            elif kind == "L":
                message = event.get("message")
                if not isinstance(message, str):
                    continue
                label = LEVELS.get(event.get("level"), "Log")
                if progress := TRACKER.search(message):
                    label = "Progress " + progress[1] + " / " + progress[2]
                refs = {k: self._reference(k, v) for k, v in identifiers(message).items()}
            elif kind == "SE" and event.get("type") in ("METHOD", "GENERATOR", "UNTRACKED_GENERATOR"):
                name = event.get("name")
                if not isinstance(name, str) or not LABEL.fullmatch(name):
                    continue
                label = "Step · " + self.redactor.text(name)
            elif kind == "STB":
                label = "Exception"
            else:
                # No console echo, arguments, return values, locals, HTML or free-form text.
                continue
            with self.lock:
                seq = self.events[-1]["seq"] + 1 if self.events else 1
                position = self.position()
                entry = dict(seq=seq, time=time.strftime("%H:%M:%S"), run=run, task=task,
                             label=label, refs=refs, after_line=position)
                if (kind == "SE" and previous and self.events and self.events[-1] is previous
                        and previous["label"] == label and previous["after_line"] == position):
                    entry["repeat"] = previous.get("repeat", 1) + 1
                    self.events.pop()
                self.events.append(entry)
                previous = entry
            if kind in ("ET", "ER"):
                task = ""
            if kind == "ER":
                run = ""
