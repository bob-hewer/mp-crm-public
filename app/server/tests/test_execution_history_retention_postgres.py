"""Detailed history expiry cannot remove a replay or recovery barrier."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest
from sqlalchemy import func, insert, select, update

from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.context import ExecutionContext, execution_context
from mp_crm.core.execution.durable_jobs import DurableJobs
from mp_crm.core.execution.errors import ExecutionHistoryExpiredError
from mp_crm.core.execution.i_job_repository import IJobRepository
from mp_crm.core.execution.json_codec import json_object
from mp_crm.core.execution.models import HandlerKey, JobRequest
from mp_crm.core.identity.virtual_identity_models import SYSTEM_USER_ID
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.core.workflows.timer_models import schedule_request
from mp_crm.orm.calculations.deferred import pending_calculations
from mp_crm.orm.execution.history_retention import (
    CHILD_BATCH,
    ExecutionHistoryRetention,
)
from mp_crm.orm.execution.tables import attempts, audit, events, jobs, receipts
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.orm.workflows.tables import runs, steps, versions
from mp_crm.records.errors import VersionConflictError
from mp_crm.records.lifecycle import retention_key
from mp_crm.records.storage import fields_table, identity_table
from mp_crm.workers.history_cleanup import ExecutionHistoryCleanupWorker
from mp_crm.workers.host import WorkerHost
from mp_crm.workers.workflow_timer import WorkflowTimerHandler
from tests.execution_support import ExpectedRollbackError, request, setup
from tests.test_auth_postgres import login_client, run_http_scenario
from tests.test_identity_postgres import run_identity_scenario
from tests.test_workflow_runtime_postgres import finish, publish
from tests.test_workflow_timers_postgres import publish as publish_timer

if TYPE_CHECKING:
    from uuid import UUID

    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
EXTRA_ATTEMPTS = 20
EXPECTED_DISTINCT_RUNS = 2


async def age_jobs(harness: IdentityHarness, job_ids: tuple[UUID, ...]) -> None:
    async with harness.database.engine.begin() as connection:
        await connection.execute(
            update(jobs)
            .where(jobs.c.id.in_(job_ids))
            .values(
                status="succeeded",
                finished_at=func.clock_timestamp() - timedelta(days=91),
                lease_token=None,
                worker_id=None,
                leased_until=None,
            )
        )


async def immutable_counts(harness: IdentityHarness) -> tuple[int, ...]:
    async with harness.database.engine.connect() as connection:
        return tuple(
            [
                int(
                    (await connection.scalar(select(func.count()).select_from(table)))
                    or 0
                )
                for table in (audit, events, receipts, versions)
            ]
        )


def test_history_expires_and_exact_invocation_job_keys_survive() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, item = await setup(harness)
        workflow = await publish(harness, actor.id)
        service = await harness.container.get(WorkflowExecutions)
        run = await service.invoke(
            actor.id, workflow, "retained-key", {"name": "Private output"}
        )
        worker = await harness.container.get(WorkerHost)
        await finish(worker)
        durable = await harness.container.get(DurableJobs)
        original = request(actor, item, key="retained-job-key")
        job = (await durable.enqueue(original)).job
        assert (await worker.once()).status == "succeeded"
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(runs)
                .where(runs.c.id == run.id)
                .values(
                    finished_at=func.clock_timestamp() - timedelta(days=91),
                )
            )
            await connection.execute(
                update(jobs).values(
                    finished_at=func.clock_timestamp() - timedelta(days=91)
                )
            )
        async with harness.database.engine.begin() as connection:
            event_id = await connection.scalar(select(events.c.id).limit(1))
            assert event_id is not None
            await connection.execute(
                insert(receipts).values(
                    event_id=event_id,
                    subscription="retention.fixture",
                    subscription_version=1,
                    job_id=job.id,
                )
            )
        before = await immutable_counts(harness)
        cleanup = await harness.container.get(ExecutionHistoryCleanupWorker)
        for _ in range(5):
            if (await cleanup.once()).status == "idle":
                break
        assert await immutable_counts(harness) == before
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(runs.c.checkpoint_json).where(runs.c.id == run.id)
                )
                == "{}"
            )
            assert await connection.scalar(select(func.count()).select_from(steps)) == 0
            assert (
                await connection.scalar(select(func.count()).select_from(attempts)) == 0
            )
            # Scrubbed content is deliberately invalid to the checkpoint decoder.
            assert (
                await connection.scalar(
                    select(jobs.c.payload_json).where(jobs.c.id == job.id)
                )
                == "{}"
            )
        for operation in (
            lambda: service.get(actor.id, run.id),
            lambda: service.invoke(
                actor.id, workflow, "retained-key", {"name": "Private output"}
            ),
        ):
            with pytest.raises(ExecutionHistoryExpiredError):
                await operation()
        with pytest.raises(VersionConflictError):
            await service.invoke(
                actor.id, workflow, "retained-key", {"name": "Changed"}
            )
        repository = await harness.container.get(IWorkflowExecutionRepository)
        uow = await harness.container.get(SqlAlchemyUnitOfWork)
        receipt = await uow.execute(
            lambda: repository.replay_receipt(actor.id, "retained-key"), read=True
        )
        assert receipt is not None
        assert receipt.id == run.id
        assert receipt.history_expired
        repeated = await durable.enqueue(original)
        assert not repeated.created
        assert repeated.job.id == job.id
        with pytest.raises(ExecutionHistoryExpiredError):
            repeated.job.public()
        assert (await worker.once()).status == "idle"

    run_identity_scenario(scenario, timeout=60)


def test_partial_cleanup_rollback_and_fresh_owner_resume() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, item = await setup(harness)
        job = (
            await (await harness.container.get(DurableJobs)).enqueue(
                request(actor, item)
            )
        ).job
        await age_jobs(harness, (job.id,))
        async with harness.database.engine.begin() as connection:
            clock = await connection.scalar(select(func.clock_timestamp()))
            await connection.execute(
                insert(attempts),
                [
                    {
                        "job_id": job.id,
                        "epoch": epoch,
                        "worker_id": uuid4(),
                        "started_at": clock,
                        "ended_at": clock,
                        "outcome": "checkpoint",
                        "failure_message": "Private diagnostic",
                    }
                    for epoch in range(1, CHILD_BATCH + EXTRA_ATTEMPTS + 1)
                ],
            )
        uow = await harness.container.get(SqlAlchemyUnitOfWork)
        history = ExecutionHistoryRetention(uow)

        async def rollback() -> None:
            await history.purge_expired()
            raise ExpectedRollbackError

        with pytest.raises(ExpectedRollbackError):
            await uow.execute(rollback)
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(jobs.c.history_purged_at).where(jobs.c.id == job.id)
                )
                is None
            )
            assert (
                await connection.scalar(select(func.count()).select_from(attempts))
                == CHILD_BATCH + EXTRA_ATTEMPTS
            )
        assert await uow.execute(history.purge_expired) == CHILD_BATCH + 1
        repo = await harness.container.get(IJobRepository)
        with pytest.raises(ExecutionHistoryExpiredError):
            await uow.execute(lambda: repo.retry(job.id, job.version))
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(select(func.count()).select_from(attempts))
                == EXTRA_ATTEMPTS
            )
        # A new maintenance owner needs no in-process cursor or cached payload.
        assert (
            await uow.execute(ExecutionHistoryRetention(uow).purge_expired)
            == EXTRA_ATTEMPTS + 1
        )
        assert await uow.execute(history.purge_expired) == 0

    run_identity_scenario(scenario, timeout=60)


def test_active_workflow_calculation_and_failed_trash_recovery_keep_history() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, item = await setup(harness)
        workflow = await publish(harness, actor.id)
        service = await harness.container.get(WorkflowExecutions)
        run = await service.invoke(actor.id, workflow, "active", {"name": "Pinned"})
        worker = await harness.container.get(WorkerHost)
        assert (await worker.once()).status == "succeeded"
        async with harness.database.engine.begin() as connection:
            old_step = (
                await connection.scalars(
                    select(steps.c.job_id)
                    .where(steps.c.run_id == run.id)
                    .order_by(steps.c.revision)
                )
            ).first()
            assert old_step is not None
        await age_jobs(harness, (old_step,))
        durable = await harness.container.get(DurableJobs)
        calculation = (
            await durable.enqueue(request(actor, item, key="calculation-pin"))
        ).job
        uow = await harness.container.get(SqlAlchemyUnitOfWork)
        repo = await harness.container.get(IJobRepository)
        async with harness.database.engine.begin() as connection:
            stamp = await connection.scalar(
                select(func.clock_timestamp() - timedelta(days=200))
            )
            assert isinstance(stamp, datetime)
            await connection.execute(
                update(identity_table)
                .where(identity_table.c.id == item.id)
                .values(deleted_at=stamp)
            )
        trash = (
            await uow.execute(
                lambda: repo.enqueue(
                    JobRequest(
                        HandlerKey("records.trash_purge", 1),
                        {"recordId": str(item.id)},
                        ExecutionContext(
                            SYSTEM_USER_ID,
                            SYSTEM_USER_ID,
                            uuid4(),
                            origin="maintenance",
                        ),
                        idempotency_key=retention_key(item.id, stamp),
                        namespace="event",
                    )
                )
            )
        ).job
        await age_jobs(harness, (calculation.id, trash.id))
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(jobs)
                .where(jobs.c.id.in_((calculation.id, trash.id)))
                .values(status="failed")
            )
            # The real pending owner has real object/field foreign keys.
            field = (
                await connection.execute(
                    select(fields_table.c.object_id, fields_table.c.id).limit(1)
                )
            ).one()
            await connection.execute(
                insert(pending_calculations).values(
                    job_id=calculation.id, object_id=field.object_id, field_id=field.id
                )
            )
        assert (
            await (await harness.container.get(ExecutionHistoryCleanupWorker)).once()
        ).status == "idle"
        async with harness.database.engine.connect() as connection:
            assert not (
                await connection.scalars(
                    select(jobs.c.id).where(jobs.c.history_purged_at.is_not(None))
                )
            ).all()
        await finish(worker)
        async with harness.database.engine.begin() as connection:
            # Recent completion pins even very old successful deliveries.
            await connection.execute(
                update(runs)
                .where(runs.c.id == run.id)
                .values(finished_at=func.clock_timestamp() - timedelta(days=89))
            )
        assert (
            await (await harness.container.get(ExecutionHistoryCleanupWorker)).once()
        ).status == "idle"

    run_identity_scenario(scenario, timeout=60)


def test_effective_failed_run_and_http_410_before_scrubbed_history_decode() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, _ = await login_client(client)
        actor, _ = await setup(harness)
        workflow = await publish(harness, actor.id)
        service = await harness.container.get(WorkflowExecutions)
        run = await service.invoke(actor.id, workflow, "failed", {"name": "Failed"})
        assert run.job_id is not None
        await age_jobs(harness, (run.job_id,))
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(jobs).where(jobs.c.id == run.job_id).values(status="failed")
            )
            assert (
                await connection.scalar(
                    select(runs.c.status).where(runs.c.id == run.id)
                )
                == "running"
            )
        cleanup = await harness.container.get(ExecutionHistoryCleanupWorker)
        assert (await cleanup.once()).status == "succeeded"
        headers = {"X-CSRF-Token": csrf}
        for path, method, body in (
            (f"/api/operations/jobs/{run.job_id}", "get", None),
            (
                f"/api/operations/jobs/{run.job_id}/retry",
                "post",
                {"expectedVersion": 1},
            ),
            (f"/api/workflow-runs/{run.id}", "get", None),
            (f"/api/workflow-runs/{run.id}/retry", "post", {"expectedRevision": 1}),
        ):
            response = await client.request(method, path, headers=headers, json=body)
            assert response.status_code == HTTPStatus.GONE, response.text
            assert response.json()["error"]["code"] == "EXECUTION_HISTORY_EXPIRED"
            assert response.json()["error"]["humanCode"] == "W406"
        async with harness.database.engine.connect() as connection:
            row = (
                await connection.execute(select(runs).where(runs.c.id == run.id))
            ).one()
            assert row.status == "failed"
            assert row.finished_at is not None

    run_http_scenario(scenario)


@pytest.mark.parametrize("rollback", [False, True])
def test_retirement_serializes_retry_and_other_cleanup_with_parent_lock(
    *, rollback: bool
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        workflow = await publish(harness, actor.id)
        run = await (await harness.container.get(WorkflowExecutions)).invoke(
            actor.id, workflow, "race", {"name": "Once"}
        )
        assert run.job_id is not None
        job_id = run.job_id
        await age_jobs(harness, (job_id,))
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(jobs).where(jobs.c.id == job_id).values(status="failed")
            )
        uow = await harness.container.get(SqlAlchemyUnitOfWork)
        repo = await harness.container.get(IJobRepository)
        retired, release, retry_started = (
            asyncio.Event(),
            asyncio.Event(),
            asyncio.Event(),
        )

        async def retire() -> int:
            result = await ExecutionHistoryRetention(uow).purge_expired()
            retired.set()
            await release.wait()
            if rollback:
                raise ExpectedRollbackError
            return result

        async def retry() -> object:
            retry_started.set()
            return await repo.retry(job_id, 1)

        retirement = asyncio.create_task(uow.execute(retire))
        retrying: asyncio.Task[object] | None = None
        try:
            await asyncio.wait_for(retired.wait(), 10)
            # A competing maintenance transaction skips the locked parent/job.
            assert await uow.execute(ExecutionHistoryRetention(uow).purge_expired) == 0
            retrying = asyncio.create_task(uow.execute(retry))
            await asyncio.wait_for(retry_started.wait(), 10)
            with pytest.raises(TimeoutError):
                await asyncio.wait_for(asyncio.shield(retrying), 0.1)
            release.set()
            if rollback:
                with pytest.raises(ExpectedRollbackError):
                    await retirement
                await retrying
                stored = await uow.execute(lambda: repo.get(job_id), read=True)
                assert stored.status == "queued"
                assert json_object(stored.payload_json)["runId"] == str(run.id)
            else:
                await retirement
                with pytest.raises(ExecutionHistoryExpiredError):
                    await retrying
                with pytest.raises(ExecutionHistoryExpiredError):
                    await uow.execute(lambda: repo.retry(job_id, 1))
        finally:
            release.set()
            await settle_tasks(retirement, retrying)

    run_identity_scenario(scenario, timeout=60)


def test_expired_exact_timer_receipt_preserves_next_occurrence() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        due = datetime.now(UTC) - timedelta(seconds=1)
        workflow = await publish_timer(
            harness,
            actor.id,
            "schedule",
            {
                "actorId": str(actor.id),
                "startAt": due.isoformat(),
                "intervalSeconds": 60,
            },
        )
        repository = await harness.container.get(IWorkflowExecutionRepository)
        queue = await harness.container.get(IJobRepository)
        uow = await harness.container.get(SqlAlchemyUnitOfWork)
        version = await uow.execute(lambda: repository.published(workflow), read=True)
        async with harness.database.engine.begin() as connection:
            source = await connection.scalar(
                select(jobs.c.payload_json)
                .where(jobs.c.handler == "workflow.timer")
                .limit(1)
            )
            assert source is not None
            due = datetime.fromisoformat(str(json_object(source)["scheduledAt"]))
            await connection.execute(
                update(jobs)
                .where(jobs.c.handler == "workflow.timer")
                .values(run_at=func.clock_timestamp())
            )
        occurrence = schedule_request(version, due)
        worker = await harness.container.get(WorkerHost)
        await finish(worker)
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(runs)
                .where(runs.c.workflow_id == workflow)
                .values(finished_at=func.clock_timestamp() - timedelta(days=91))
            )
            await connection.execute(
                update(jobs)
                .where(jobs.c.status == "succeeded")
                .values(finished_at=func.clock_timestamp() - timedelta(days=91))
            )
        cleanup = await harness.container.get(ExecutionHistoryCleanupWorker)
        for _ in range(5):
            if (await cleanup.once()).status == "idle":
                break
        repeated = await uow.execute(lambda: queue.enqueue(occurrence))
        assert not repeated.created
        assert repeated.job.history_purged_at is not None
        handler = await harness.container.get(WorkflowTimerHandler)
        # Production occurrence consumer must ACK the compact run receipt,
        # rather than decode its removed checkpoint or abort the schedule chain.
        await uow.execute(
            lambda: handler.execute(
                occurrence.context, handler.validate(occurrence.payload)
            )
        )
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(func.count())
                    .select_from(runs)
                    .where(runs.c.workflow_id == workflow)
                )
                == 1
            )
            assert (
                await connection.scalar(
                    select(func.count())
                    .select_from(jobs)
                    .where(
                        jobs.c.handler == "workflow.timer", jobs.c.status == "queued"
                    )
                )
                == 1
            )
        distinct = schedule_request(version, due + timedelta(seconds=60))
        application = await harness.container.get(IUnitOfWork)
        with execution_context(distinct.context):
            await application.execute(
                lambda: handler.execute(
                    distinct.context, handler.validate(distinct.payload)
                )
            )
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(func.count())
                    .select_from(runs)
                    .where(runs.c.workflow_id == workflow)
                )
                == EXPECTED_DISTINCT_RUNS
            )

    run_identity_scenario(scenario, timeout=60)


async def settle_tasks(
    retirement: asyncio.Task[int], retrying: asyncio.Task[object] | None
) -> None:
    for task in (retirement, retrying):
        if task is not None and not task.done():
            task.cancel()
    await asyncio.gather(retirement, return_exceptions=True)
    if retrying is not None:
        await asyncio.gather(retrying, return_exceptions=True)


@pytest.mark.parametrize("missing", [False, True])
def test_failed_trash_history_expires_when_original_lifetime_is_gone(
    *, missing: bool
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        _, item = await setup(harness)
        uow = await harness.container.get(SqlAlchemyUnitOfWork)
        repo = await harness.container.get(IJobRepository)
        async with harness.database.engine.begin() as connection:
            original = await connection.scalar(
                select(func.clock_timestamp() - timedelta(days=200))
            )
            assert isinstance(original, datetime)
            await connection.execute(
                update(identity_table)
                .where(identity_table.c.id == item.id)
                .values(deleted_at=original + timedelta(days=1))
            )
        record_id = uuid4() if missing else item.id
        payload = JobRequest(
            HandlerKey("records.trash_purge", 1),
            {"recordId": str(record_id)},
            ExecutionContext(
                SYSTEM_USER_ID, SYSTEM_USER_ID, uuid4(), origin="maintenance"
            ),
            idempotency_key=retention_key(record_id, original),
            namespace="event",
        )
        job = (await uow.execute(lambda: repo.enqueue(payload))).job
        await age_jobs(harness, (job.id,))
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(jobs).where(jobs.c.id == job.id).values(status="failed")
            )
        assert (
            await (await harness.container.get(ExecutionHistoryCleanupWorker)).once()
        ).status == "succeeded"
        with pytest.raises(ExecutionHistoryExpiredError):
            await uow.execute(lambda: repo.get(job.id), read=True)

    run_identity_scenario(scenario)
