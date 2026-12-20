"""Stop the whole session we launched, even when RCC exits before its children."""

import os
import signal
import subprocess
import time


def stop_group(proc):
    try:
        os.killpg(proc.pid, signal.SIGTERM)
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            proc.poll()
            os.killpg(proc.pid, 0)
            time.sleep(0.05)
        os.killpg(proc.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    try:
        proc.wait(timeout=3)
    except subprocess.TimeoutExpired as exc:
        raise ValueError("Could not confirm that RCC stopped.") from exc
