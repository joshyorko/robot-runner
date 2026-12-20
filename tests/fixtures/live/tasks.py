"""Exercise existing log calls with synthetic SDK claim values and no queue I/O."""

import json
import os
import time
from dataclasses import asdict
from pathlib import Path
from uuid import UUID

from actions.robot_utils import ProgressTracker, RobotLog
from actions.work_items._fencing import WorkItemClaim
from robocorp.tasks import task


def check_invoice():
    return True


@task
def process():
    check_invoice()
    worker = os.environ["TEST_WORKER"]
    first = worker == "worker-1"
    owner = str(UUID(int=1 if first else 2))
    logger = RobotLog()
    claim = WorkItemClaim("invoice-A" if first else "invoice-B", owner, 1)
    logger.info("[%s] %s", worker, claim)
    logger.info("No worker identity here")
    ProgressTracker("Items", 4).update(1, "private detail")
    # Hold both workers until the test has seen their independent events.
    deadline = time.monotonic() + 20
    while not Path("continue").exists() and time.monotonic() < deadline:
        time.sleep(.05)
    if not first:
        retry = WorkItemClaim("invoice-A", owner, 2)
        logger.info(json.dumps({**asdict(retry), "worker_id": worker, "launch_id": "second",
                                "queue_name": "test-queue", "attempt_id": "second-attempt"}))
        logger.info("%s", retry)
