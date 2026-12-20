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
MAX_CLIENTS = 16
MAX_CONNECTIONS = 128
MAX_LINE = 256 * 1024
MAX_MEMO = 2 * 1024 * 1024
MAX_EVENTS = 512
LEVELS = {"D": "Debug", "I": "Info", "W": "Warning", "E": "Error", "F": "Failure"}
LABEL = re.compile(r"[A-Za-z_][A-Za-z0-9_.-]{0,63}")
CLAIM = re.compile(r"WorkItemClaim\(item_id='([\w.-]+)', owner_id='([\w.-]+)', epoch=(\d{1,12})\)")


class Lines:
    """One readlines iterator per socket, with bounds on the decoder's memo tables."""

    def __init__(self, connection):
        self.connection = connection

    def readlines(self):
        pending = bytearray()
        memo_bytes = entries = records = 0
        while chunk := self.connection.recv(16384):
            pending.extend(chunk)
            while (end := pending.find(b"\n")) >= 0:
                line = bytes(pending[:end+1])
                del pending[:end+1]
                records += 1
                if line.startswith((b"M ", b"P ")):
                    memo_bytes += len(line)
                    entries += 1
                if len(line) > MAX_LINE or entries > 16384 or memo_bytes > MAX_MEMO or records > 100000:
                    raise ValueError("Stream limit")
                yield line.decode("utf-8")
            if len(pending) > MAX_LINE:
                raise ValueError("Line limit")
        if pending:
            raise ValueError("Incomplete log record")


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
    def __init__(self, redactor):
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
        count = 0
        while not self.closing:
            try:
                client, _ = self.server.accept()
            except TimeoutError:
                continue
            except OSError:
                break
            with self.lock:
                if self.closing or len(self.clients) >= MAX_CLIENTS or count >= MAX_CONNECTIONS:
                    client.close()
                    self.limited = True
                    continue
                count += 1
                thread = threading.Thread(target=self._receive, args=(client,), daemon=True)
                self.clients[client] = thread
                try:
                    thread.start()
                except RuntimeError:
                    self.clients.pop(client)
                    client.close()
                    self.limited = True

    def _receive(self, client):
        try:
            with client:
                self.decode(Lines(client))
        except (OSError, ValueError, LookupError, RuntimeError, TypeError, OverflowError, AttributeError):
            # Decoder exceptions can contain the raw record.
            self.limited = True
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
        for event in log.iter_decoded_log_format_from_stream(stream):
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
            elif kind == "SE" and event.get("type") == "METHOD":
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
                self.events.append(dict(seq=seq, time=time.strftime("%H:%M:%S"), run=run,
                                        task=task, label=label, refs=refs))
            if kind in ("ET", "ER"):
                task = ""
            if kind == "ER":
                run = ""
