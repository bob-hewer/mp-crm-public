from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING
from unittest.mock import AsyncMock, Mock, patch
from uuid import uuid4

import pytest
from sqlalchemy import func, select

from mp_crm.core.contracts import InactiveUnitOfWorkError
from mp_crm.core.execution.durable_jobs import DurableJobs
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.core.workflows.scheduler import WorkflowStepScheduler
from mp_crm.files.i_storage import IBlobStorage
from mp_crm.orm.collaboration.blob_cleanup import BATCH_SIZE, BlobCleanupRepository
from mp_crm.orm.collaboration.tables import blob_deletions
from mp_crm.records.reader import RecordReader
from mp_crm.workers.blob_cleanup import BlobCleanupWorker
from mp_crm.workers.host import WorkerHost
from mp_crm.workers.ports import WorkerPorts
from mp_crm.workers.runtime import WorkerRuntime
from mp_crm.workers.workflow_http import WorkflowHttpWorker
from tests.execution_support import ExpectedRollbackError, next_job, request, setup
from tests.test_identity_postgres import run_identity_scenario
from tests.test_workflow_runtime_postgres import finish

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from pydantic import JsonValue

    from mp_crm.core.execution.models import RunResult
    from mp_crm.core.workflows.http_models import HttpStep
    from tests.test_identity_postgres import IdentityHarness
pytestmark = pytest.mark.integration


async def run_held_lanes(
    harness: IdentityHarness,
    internal: WorkerHost,
    external: WorkflowHttpWorker,
    events: tuple[asyncio.Event, asyncio.Event],
    enqueue: Callable[[], Awaitable[object]],
) -> None:
    started, release = events
    ports = await harness.container.get(WorkerPorts)
    cleanup_started = asyncio.Event()
    internal_done, external_done, cleanup_done = (
        asyncio.Event(),
        asyncio.Event(),
        asyncio.Event(),
    )

    async def slow_delete(_backend: str, _key: str) -> None:
        with pytest.raises(InactiveUnitOfWorkError):
            _ = ports.transactions.session
        cleanup_started.set()
        await release.wait()

    storage = Mock(spec=IBlobStorage, delete=AsyncMock(side_effect=slow_delete))
    cleanup = BlobCleanupWorker(
        ports.transactions, BlobCleanupRepository(ports.transactions), storage
    )
    original_internal, original_external, original_cleanup = (
        internal.once,
        external.once,
        cleanup.once,
    )

    async def internal_once() -> RunResult:
        result = await original_internal()
        if result.status == "succeeded":
            internal_done.set()
        return result

    async def external_once() -> RunResult:
        result = await original_external()
        if result.status == "failed":
            external_done.set()
        return result

    async def cleanup_once() -> None:
        await original_cleanup()
        cleanup_done.set()

    async with harness.database.engine.begin() as connection:
        await connection.execute(
            blob_deletions.insert(),
            [{"backend": "test", "blob_key": str(i)} for i in range(BATCH_SIZE)],
        )
    stop = asyncio.Event()
    with (
        patch.object(internal, "once", side_effect=internal_once),
        patch.object(external, "once", side_effect=external_once),
        patch.object(cleanup, "once", side_effect=cleanup_once),
    ):
        task = asyncio.create_task(
            WorkerRuntime(internal, external, cleanup).run(stop, poll_seconds=0.1)
        )
        try:
            async with asyncio.timeout(5):
                await started.wait()
                await cleanup_started.wait()
                await enqueue()
                await internal_done.wait()
                assert not release.is_set()
                release.set()
                await external_done.wait()
                await cleanup_done.wait()
            assert storage.delete.await_count == BATCH_SIZE
            async with harness.database.engine.connect() as connection:
                assert (
                    await connection.scalar(
                        select(func.count()).select_from(blob_deletions)
                    )
                    == 0
                )
        finally:
            stop.set()
            await task


@pytest.mark.parametrize("lanes", [False, True])
def test_http_is_outside_transaction_and_manual_retry_keeps_remote_key(
    *, lanes: bool
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        harness.settings.workflow_http_origins = ("https://example.test",)
        actor, item = await setup(harness)
        ports = await harness.container.get(WorkerPorts)
        keys: list[str] = []
        started, release = asyncio.Event(), asyncio.Event()

        class Transport:
            async def send(self, step: HttpStep, key: str) -> dict[str, JsonValue]:
                assert step.url == "https://example.test/hook"
                with pytest.raises(InactiveUnitOfWorkError):
                    _ = ports.transactions.session
                keys.append(key)
                if len(keys) == 1:
                    if lanes:
                        started.set()
                        await release.wait()
                    raise ExpectedRollbackError
                return {"status": 200, "body": {"accepted": True, "text": "x" * 70_000}}

        external = WorkflowHttpWorker(
            ports,
            await harness.container.get(IWorkflowExecutionRepository),
            await harness.container.get(WorkflowStepScheduler),
            Transport(),
        )
        workflow_id = uuid4()
        administration = await harness.container.get(WorkflowAdministration)
        await administration.save(
            actor.id,
            workflow_id,
            0,
            "HTTP",
            {
                "name": "HTTP",
                "trigger": {"kind": "action"},
                "graph": {
                    "nodes": [
                        {"id": "start", "kind": "trigger", "label": "Start"},
                        {
                            "id": "http",
                            "kind": "http",
                            "label": "Request",
                            "config": {"url": "https://example.test/hook"},
                        },
                        {
                            "id": "end",
                            "kind": "end",
                            "label": "End",
                            "config": {"result": {"$ref": "steps.http"}},
                        },
                    ],
                    "edges": [
                        {"source": "start", "target": "http"},
                        {"source": "http", "target": "end"},
                    ],
                },
            },
        )
        await administration.publish(actor.id, workflow_id, 1)
        executions = await harness.container.get(WorkflowExecutions)
        run = await executions.invoke(actor.id, workflow_id, "http-test", {})
        internal = await harness.container.get(WorkerHost)
        await finish(harness.container)
        if lanes:
            jobs = await harness.container.get(DurableJobs)
            await run_held_lanes(
                harness,
                internal,
                external,
                (started, release),
                lambda: jobs.enqueue(request(actor, item, key="unblocked-internal")),
            )
            reader = await harness.container.get(RecordReader)
            assert (await reader.get(item.object_key, item.id)).values[
                "name"
            ] == "Changed"
        else:
            assert (await next_job(external.once)).status == "failed"
        runs = await harness.container.get(IWorkflowExecutionRepository)
        failed = await ports.application.execute(lambda: runs.get(run.id))
        await executions.control(actor.id, run.id, failed.revision, retry=True)
        assert (await next_job(external.once)).status == "succeeded"
        await finish(harness.container)
        assert keys[0] == keys[1]
        result = await executions.get(actor.id, run.id)
        assert result["status"] == "succeeded"
        history = await ports.application.execute(
            lambda: runs.steps(run.id, 50, 0), read=True
        )
        assert any(step["output"] == result["result"] for step in history)
        assert result["result"] == {
            "status": 200,
            "body": {"accepted": True, "text": "x" * 70_000},
        }

    run_identity_scenario(scenario)
