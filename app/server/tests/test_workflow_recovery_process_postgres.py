"""P6 OS-kill matrix with real PostgreSQL leases and an independent HTTP ledger."""

from __future__ import annotations

import asyncio
import json
import os
import signal
import subprocess
import sys
from contextlib import asynccontextmanager, suppress
from typing import TYPE_CHECKING
from uuid import UUID, uuid4

import pytest
from sqlalchemy import func, select

from mp_crm.core.execution.job_administration import JobAdministration
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.orm.execution.tables import attempts, jobs
from mp_crm.records.reader import RecordReader
from mp_crm.workers.host import WorkerHost
from tests.execution_support import OBJECT, next_job, setup
from tests.test_identity_postgres import run_identity_scenario
from tests.workflow_recovery_receiver import Receiver

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator
    from pathlib import Path

    from mp_crm.core.workflows.execution_models import WorkflowRun
    from mp_crm.records.models import RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
EXPECTED_RECORDS = 2
EXPECTED_ATTEMPTS = 3
MAX_LEASE_WAIT = 35
PROCESS_SECONDS = 20


@asynccontextmanager
async def child(
    config: Path,
    point: str = "none",
    *,
    expected_job: UUID | None = None,
) -> AsyncGenerator[tuple[subprocess.Popen[str], int]]:
    process = await asyncio.to_thread(
        subprocess.Popen,
        [
            sys.executable,
            "-u",
            "-m",
            "tests.workflow_recovery_process",
            "--config",
            str(config),
            "--point",
            point,
            *(
                ["--expected-job", str(expected_job)]
                if expected_job is not None
                else []
            ),
        ],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
    )
    worker_id: int | None = None
    try:
        assert process.stdout is not None
        line = await asyncio.wait_for(
            asyncio.to_thread(process.stdout.readline), PROCESS_SECONDS
        )
        if not line:
            assert process.stderr is not None
            pytest.fail(await asyncio.to_thread(process.stderr.read))
        ready = json.loads(line)
        worker_id = int(ready["ready"])
        assert worker_id > 0
        yield process, worker_id
    finally:
        if process.poll() is None:
            if worker_id is not None:
                terminate(worker_id)
            else:
                process.kill()
            await asyncio.to_thread(process.wait, 10)
        for stream in (process.stdout, process.stderr):
            if stream is not None:
                stream.close()


def terminate(worker_id: int) -> None:
    # A Windows venv redirector may have a different PID from its interpreter.
    # Kill the exact interpreter ID from our startup handshake, never a name/port.
    with suppress(ProcessLookupError):
        os.kill(
            worker_id, signal.SIGTERM if sys.platform == "win32" else signal.SIGKILL
        )


async def crash(config: Path, point: str) -> int:
    async with child(config, point) as (process, worker_id):
        assert process.stdout is not None
        line = await asyncio.wait_for(
            asyncio.to_thread(process.stdout.readline), PROCESS_SECONDS
        )
        if not line:
            assert process.stderr is not None
            pytest.fail(await asyncio.to_thread(process.stderr.read))
        assert json.loads(line) == {"paused": point, "pid": worker_id}
        terminate(worker_id)
        code = await asyncio.to_thread(process.wait, 10)
        assert code != 0
        return code


async def restart(
    config: Path,
    *,
    retry_attempt: bool = False,
    expected_job: UUID | None = None,
) -> str:
    point = "retry_attempt" if retry_attempt else "none"
    async with child(config, point, expected_job=expected_job) as (process, _worker_id):
        output, errors = await asyncio.to_thread(
            process.communicate, timeout=PROCESS_SECONDS
        )
        assert process.returncode == 0, errors
        observations = [json.loads(line) for line in output.splitlines()]
        assert observations
        if retry_attempt and observations[-1]["external"]["status"] == "queued":
            return output
        assert observations[-1]["internal"]["status"] == "idle"
        assert observations[-1]["external"]["status"] == "idle"
        return output


def definition(origin: str) -> dict[str, object]:
    return {
        "name": "P6 create then HTTP",
        "trigger": {"kind": "action"},
        "graph": {
            "nodes": [
                {"id": "start", "kind": "trigger", "label": "Start"},
                {
                    "id": "create",
                    "kind": "create",
                    "label": "Durable internal effect",
                    "config": {"objectKey": OBJECT, "values": {"name": "P6 once"}},
                },
                {
                    "id": "http",
                    "kind": "http",
                    "label": "External effect",
                    "config": {"url": origin + "/effect", "method": "POST"},
                },
                {
                    "id": "end",
                    "kind": "end",
                    "label": "End",
                    "config": {"result": {"$ref": "steps.http"}},
                },
            ],
            "edges": [
                {"source": "start", "target": "create"},
                {"source": "create", "target": "http"},
                {"source": "http", "target": "end"},
            ],
        },
    }


async def prepare(
    harness: IdentityHarness, origin: str
) -> tuple[RecordResult, WorkflowRun, Path]:
    harness.settings.workflow_http_origins = (origin,)
    actor, _ = await setup(harness)
    administration = await harness.container.get(WorkflowAdministration)
    workflow_id = uuid4()
    await administration.save(actor.id, workflow_id, 0, "P6", definition(origin))
    await administration.publish(actor.id, workflow_id, 1)
    executions = await harness.container.get(WorkflowExecutions)
    run = await executions.invoke(actor.id, workflow_id, "p6", {})
    # Keep the kill gate on a real record-creating step, rather than the trigger.
    worker = await harness.container.get(WorkerHost)
    assert (await next_job(worker.once)).status == "succeeded"
    config = harness.settings.file_storage_root / "recovery-process.json"
    config.write_text(
        json.dumps(
            {
                "env": "test",
                "database_url": harness.settings.database_url.get_secret_value(),
                "file_storage_root": str(harness.settings.file_storage_root),
                "configuration_source_root": str(
                    harness.settings.configuration_source_root
                ),
                "workflow_http_origins": [origin],
            }
        ),
        encoding="utf-8",
    )
    return actor, run, config


async def wait_due(harness: IdentityHarness, job_id: UUID) -> None:
    # PostgreSQL owns eligibility; the event loop owns the bounded wait.
    async with asyncio.timeout(MAX_LEASE_WAIT):
        while True:
            async with harness.database.engine.connect() as connection:
                status, run_at, leased_until, now = (
                    await connection.execute(
                        select(
                            jobs.c.status,
                            jobs.c.run_at,
                            jobs.c.leased_until,
                            func.clock_timestamp(),
                        ).where(jobs.c.id == job_id)
                    )
                ).one()

            assert status in {"queued", "running"}, (job_id, status)
            deadline = leased_until if status == "running" else run_at
            assert deadline is not None, (job_id, status)

            if deadline <= now:
                return

            seconds = (deadline - now).total_seconds()
            await asyncio.sleep(min(seconds + 0.1, 0.25))


@pytest.mark.parametrize(
    "point",
    [
        "before_claim",
        "after_claim",
        "before_commit",
        "after_commit",
        "remote_accept",
        "during_retry",
        "cancel_before_commit",
    ],
)
def test_kill_matrix_recovers_after_two_process_restarts(point: str) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        receiver = Receiver(
            harness.settings.file_storage_root / "receiver.sqlite",
            drop=point == "during_retry",
        )
        with receiver.serve() as origin:
            actor, run, config = await prepare(harness, origin)
            executions = await harness.container.get(WorkflowExecutions)
            if point in {"remote_accept", "during_retry"}:
                worker = await harness.container.get(WorkerHost)
                assert (await next_job(worker.once)).status == "succeeded"
            crash_at = "before_commit" if point == "cancel_before_commit" else point
            exit_code = await crash(config, crash_at)
            # Killing the worker never changes the receiver's accepted effect.
            receiver.drop = False
            current = await executions.get(actor.id, run.id)
            if point == "cancel_before_commit":
                await executions.control(
                    actor.id, run.id, int(str(current["revision"])), retry=False
                )
            first_restart = await restart(config)
            current = await executions.get(actor.id, run.id)
            expected_job = (
                UUID(str(current["jobId"])) if current["status"] == "running" else None
            )
            if expected_job is not None:
                await wait_due(harness, expected_job)

            second_restart = await restart(config, expected_job=expected_job)
            result = await executions.get(actor.id, run.id)
            cancelled = point == "cancel_before_commit"
            assert result["status"] == ("cancelled" if cancelled else "succeeded"), (
                point,
                current["status"],
                current["jobId"],
                first_restart,
                second_restart,
                result["status"],
            )
            assert result["finishedAt"] is not None
            assert await (await harness.container.get(RecordReader)).count(OBJECT) == (
                1 if cancelled else EXPECTED_RECORDS
            )
            effects, attempts_count = receiver.counts()
            assert effects == (0 if cancelled else 1)
            assert attempts_count == (
                2 if point in {"remote_accept", "during_retry"} else effects
            )
            async with harness.database.engine.connect() as connection:
                assert (
                    await connection.scalar(
                        select(func.count())
                        .select_from(jobs)
                        .where(jobs.c.status.in_(("running", "queued")))
                    )
                    == 0
                )
                assert (
                    await connection.scalar(
                        select(func.count())
                        .select_from(attempts)
                        .where(attempts.c.ended_at.is_(None))
                    )
                    == 0
                )
            sys.stdout.write(
                json.dumps(
                    {
                        "killPoint": point,
                        "exitCode": exit_code,
                        "restarts": 2,
                        "status": result["status"],
                        "logicalEffects": effects,
                        "httpAttempts": attempts_count,
                    }
                )
                + "\n"
            )

    run_identity_scenario(scenario, timeout=100)


def test_real_http_retry_is_bounded_visible_and_manual_replay_keeps_effect_key() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        receiver = Receiver(
            harness.settings.file_storage_root / "retry.sqlite", drop=True
        )
        with receiver.serve() as origin:
            actor, run, config = await prepare(harness, origin)
            executions = await harness.container.get(WorkflowExecutions)
            operations = await harness.container.get(JobAdministration)
            for attempt in range(EXPECTED_ATTEMPTS):
                await restart(config, retry_attempt=True)
                current = await executions.get(actor.id, run.id)
                job_id = UUID(str(current["jobId"]))
                job = await operations.get(actor.id, job_id)
                assert job.attempts == attempt + 1
                assert receiver.counts() == (1, attempt + 1)
                if attempt + 1 < EXPECTED_ATTEMPTS:
                    assert job.status == "queued"
                    await wait_due(harness, job_id)
                else:
                    assert current["status"] == job.status == "failed"
                    assert job.failure_code == "retryable_error"
                    assert job.finished_at is not None
                    history = await operations.attempts(actor.id, job_id)
                    assert len(history) == EXPECTED_ATTEMPTS
                    assert all(item["endedAt"] is not None for item in history)
            assert receiver.counts() == (1, EXPECTED_ATTEMPTS)
            receiver.drop = False
            current = await executions.get(actor.id, run.id)
            await executions.control(
                actor.id, run.id, int(str(current["revision"])), retry=True
            )
            await restart(config)
            assert (await executions.get(actor.id, run.id))["status"] == "succeeded"
            assert receiver.counts() == (1, EXPECTED_ATTEMPTS + 1)
            assert (
                await (await harness.container.get(RecordReader)).count(OBJECT)
                == EXPECTED_RECORDS
            )

    run_identity_scenario(scenario, timeout=90)
