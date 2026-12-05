"""Subprocess test driver: production workers, test-only deterministic kill gates."""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from datetime import timedelta
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING
from unittest.mock import patch
from uuid import UUID

from mp_crm.bootstrap.container import create_container
from mp_crm.core.config import Settings
from mp_crm.core.workflows.http_models import (
    HTTP_WORKFLOW_HANDLER,
    IWorkflowHttpTransport,
)
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.core.workflows.machine import current_node
from mp_crm.orm.database import Database
from mp_crm.workers.host import WorkerHost
from mp_crm.workers.ports import WorkerPorts
from mp_crm.workers.workflow_http import WorkflowHttpWorker
from tests.execution_support import next_job, pending_jobs

if TYPE_CHECKING:
    from pydantic import JsonValue

    from mp_crm.core.execution.models import (
        HandlerKey,
        JobBatchResult,
        JobClaim,
        RunResult,
    )
    from mp_crm.core.workflows.execution_models import WorkflowRun
    from mp_crm.core.workflows.http_models import HttpStep
    from mp_crm.core.workflows.machine import Checkpoint

TEST_LEASE = timedelta(seconds=25)


async def pause(point: str) -> None:
    sys.stdout.write(json.dumps({"paused": point, "pid": os.getpid()}) + "\n")
    sys.stdout.flush()
    await asyncio.Event().wait()


async def drain(  # noqa: PLR0913 - recovery driver dependencies and expected work
    internal: WorkerHost,
    external: WorkflowHttpWorker,
    database: Database,
    handlers: tuple[HandlerKey, ...],
    point: str,
    *,
    expected_job: UUID | None = None,
) -> None:
    if point == "before_claim":
        await pause(point)
    expect_http_attempt = point == "retry_attempt"
    for _ in range(20):
        first = await next_job(
            internal.once,
            pending_work=partial(
                pending_jobs, database, handlers, expected_job=expected_job
            ),
        )
        second = await next_job(
            external.once,
            pending_work=partial(
                pending_jobs,
                database,
                (HTTP_WORKFLOW_HANDLER,),
                expected_job=expected_job,
            ),
        )
        if expect_http_attempt and first.status == second.status == "idle":
            second = await next_job(external.once)
        sys.stdout.write(
            json.dumps({"internal": first.public(), "external": second.public()}) + "\n"
        )
        sys.stdout.flush()
        if expect_http_attempt and second.status != "idle":
            expect_http_attempt = False
            if second.status == "queued":
                return
        if first.status == second.status == "idle":
            return
    message = "Recovery subprocess did not drain bounded workflow"
    raise RuntimeError(message)


async def run(  # noqa: C901 - deterministic kill gates around the production workers
    config: Path, point: str, *, expected_job: UUID | None = None
) -> None:
    settings = Settings.model_validate_json(
        await asyncio.to_thread(config.read_text, encoding="utf-8")
    )
    container = create_container(settings)
    try:
        internal = await container.get(WorkerHost)
        external = await container.get(WorkflowHttpWorker)
        runs = await container.get(IWorkflowExecutionRepository)
        ports = await container.get(WorkerPorts)
        transport = await container.get(IWorkflowHttpTransport)
        checkpoint, execute, send, failure = (
            runs.checkpoint,
            internal.execute_claim,
            transport.send,
            ports.repository.fail,
        )
        job_checkpoint = ports.repository.checkpoint

        async def gated_job_checkpoint(
            claim: JobClaim, result: JobBatchResult, *, budget_reason: str | None = None
        ) -> None:
            await job_checkpoint(claim, result, budget_reason=budget_reason)
            if (
                point == "before_retention_commit"
                and claim.job.handler.name == "records.trash_purge"
            ):
                await pause(point)

        async def gated_checkpoint(
            previous: WorkflowRun, state: Checkpoint, output: JsonValue = None
        ) -> WorkflowRun:
            result = await checkpoint(previous, state, output)
            if (
                point == "before_commit"
                and current_node(previous.checkpoint).kind == "create"
            ):
                await pause(point)
            return result

        async def gated_execute(claim: JobClaim) -> RunResult:
            if point == "after_claim":
                await pause(point)
            result = await execute(claim)
            if point == "after_commit":
                await pause(point)
            return result

        async def gated_send(step: HttpStep, key: str) -> dict[str, JsonValue]:
            result = await send(step, key)
            if point == "remote_accept":
                await pause(point)
            return result

        async def gated_failure(
            claim: JobClaim,
            *,
            retryable: bool,
            code: str,
            message: str | None = None,
        ) -> str:
            result = await failure(
                claim, retryable=retryable, code=code, message=message
            )
            if point == "during_retry":
                await pause(point)
            return result

        with (
            patch("mp_crm.workers.host.LEASE", TEST_LEASE),
            patch("mp_crm.workers.workflow_http.LEASE", TEST_LEASE),
            patch.object(runs, "checkpoint", side_effect=gated_checkpoint),
            patch.object(internal, "execute_claim", side_effect=gated_execute),
            patch.object(transport, "send", side_effect=gated_send),
            patch.object(ports.repository, "fail", side_effect=gated_failure),
            patch.object(
                ports.repository, "checkpoint", side_effect=gated_job_checkpoint
            ),
        ):
            await drain(
                internal,
                external,
                await container.get(Database),
                ports.handlers.keys(),
                point,
                expected_job=expected_job,
            )
    finally:
        await container.close()


def main() -> None:
    sys.stdout.write(json.dumps({"ready": os.getpid()}) + "\n")
    sys.stdout.flush()
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--point", default="none")
    parser.add_argument("--expected-job", type=UUID)
    arguments = parser.parse_args()
    factory = asyncio.SelectorEventLoop if sys.platform == "win32" else None
    with asyncio.Runner(loop_factory=factory) as runner:
        runner.run(
            run(
                arguments.config,
                arguments.point,
                expected_job=arguments.expected_job,
            )
        )


if __name__ == "__main__":
    main()
