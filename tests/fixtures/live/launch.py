"""Two overlapping real Tasks processes. No work-item adapter or database."""

import os
import subprocess
import sys
from pathlib import Path

children = []
try:
    for worker in ("worker-1", "worker-2"):
        output = Path("output") / worker
        children.append(subprocess.Popen([
            sys.executable, "-m", "robocorp.tasks", "run", "tasks.py",
            "-t", "process", "--output-dir", str(output),
        ], env={**os.environ, "TEST_WORKER": worker}))
    codes = [child.wait(timeout=45) for child in children]
    raise SystemExit(max(codes))
finally:
    for child in children:
        if child.poll() is None:
            child.kill()
            child.wait()
