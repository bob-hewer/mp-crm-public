"""Queue/worker acceptance; no sleeps and no fake database for transactional checks."""

from __future__ import annotations

import asyncio
from dataclasses import replace
from datetime import datetime, timedelta
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest
from sqlalchemy import func, select, update

from mp_crm.bootstrap.container import create_container
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordPatch
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.durable_jobs import DurableJobs
from mp_crm.core.execution.errors import ExecutionConflictError, LostLeaseError
from mp_crm.core.execution.handler_registry import HandlerRegistry
from mp_crm.core.execution.i_change_recorder import IChangeRecorder
from mp_crm.core.execution.i_job_repository import IJobRepository
from mp_crm.core.execution.models import HandlerKey
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.orm.execution.queue import JobRepository
from mp_crm.orm.execution.tables import attempts, jobs
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.reader import RecordReader
from mp_crm.workers.host import LEASE, WorkerHost
from tests.execution_support import (
    ALREADY_DUE,
    OBJECT,
    ExpectedRollbackError,
    ProbeHandler,
    context,
    history,
    next_job,
    pending_jobs,
    request,
    setup,
    worker,
)
from tests.test_identity_postgres import password_value, run_identity_scenario
from tests.value_assertions import nested_value

EXPECTED_ATTEMPT_COUNT = 2


if TYPE_CHECKING:
    from mp_crm.core.execution.context import ExecutionContext


if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.core.execution.models import (
        EnqueueResult,
        JobClaim,
        JobRecord,
        JobRequest,
    )
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


async def _stored(harness: IdentityHarness, job_id: UUID) -> JobRecord:
    raw = await harness.container.get(SqlAlchemyUnitOfWork)
    repository = await harness.container.get(IJobRepository)
    return await raw.execute(lambda: repository.get(job_id))


async def _due(harness: IdentityHarness, job_id: UUID, *, expire: bool = False) -> None:
    async with harness.database.engine.begin() as connection:
        values = {"leased_until" if expire else "run_at": ALREADY_DUE}
        await connection.execute(
            update(jobs).where(jobs.c.id == job_id).values(**values)
        )


async def _claim(
    harness: IdentityHarness, keys: tuple[HandlerKey, ...]
) -> JobClaim | None:
    raw = await harness.container.get(SqlAlchemyUnitOfWork)
    repository = await harness.container.get(IJobRepository)
    return await raw.execute(lambda: repository.claim(keys, uuid4(), LEASE))


async def _enqueue_probe(
    harness: IdentityHarness, payload: JobRequest, handler: ProbeHandler
) -> EnqueueResult:
    uow = await harness.container.get(IUnitOfWork)
    repository = await harness.container.get(IJobRepository)
    recorder = await harness.container.get(IChangeRecorder)
    service = DurableJobs(uow, repository, HandlerRegistry((handler,)), recorder)
    return await service.enqueue(replace(payload, handler=handler.key))


def test_enqueue_commits_and_rolls_back_with_the_outer_operation() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        service = await harness.container.get(DurableJobs)
        uow = await harness.container.get(IUnitOfWork)

        async def rollback() -> None:
            await service.enqueue(request(admin, item, key="rollback"))
            raise ExpectedRollbackError

        with pytest.raises(ExpectedRollbackError):
            await uow.execute(rollback)
        async with harness.database.engine.connect() as connection:
            assert await connection.scalar(select(func.count()).select_from(jobs)) == 0
        queued = await service.enqueue(request(admin, item, key="commit"))
        assert (await _stored(harness, queued.job.id)).status == "queued"

    run_identity_scenario(scenario)


def test_enqueue_idempotency_reuses_exact_request_and_rejects_changed_payload() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        service = await harness.container.get(DurableJobs)
        one = request(admin, item, key="same-request")
        first = await service.enqueue(one)
        second = await service.enqueue(
            replace(one, context=replace(one.context, correlation_id=uuid4()))
        )
        assert first.created is True
        assert second.created is False
        assert first.job.id == second.job.id
        with pytest.raises(ExecutionConflictError):
            await service.enqueue(
                replace(one, payload=one.payload | {"values": {"name": "Different"}})
            )
        assert len(await history(harness, first.job.id)) == 1

    run_identity_scenario(scenario)


def test_parallel_claims_use_distinct_rows_without_waiting_for_locked_candidate() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        service = await harness.container.get(DurableJobs)
        due = replace(request(admin, item), run_at=ALREADY_DUE)
        ids = {(await service.enqueue(due)).job.id for _ in range(2)}
        started = 0
        both = asyncio.Event()

        async def claim_one() -> JobClaim | None:
            raw = SqlAlchemyUnitOfWork(harness.database.session_factory)
            repository = JobRepository(raw)

            async def operation() -> JobClaim | None:
                nonlocal started
                result = await repository.claim(
                    (HandlerKey("records.update", 1),), uuid4(), LEASE
                )
                started += 1
                if started == EXPECTED_ATTEMPT_COUNT:
                    both.set()
                await both.wait()
                return result

            return await raw.execute(operation)

        async with asyncio.timeout(5):
            first, second = await asyncio.gather(claim_one(), claim_one())
        assert first is not None
        assert second is not None
        assert {first.job.id, second.job.id} == ids

    run_identity_scenario(scenario)


def test_unknown_handler_version_is_not_claimed() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        repository = await harness.container.get(IJobRepository)
        future = replace(
            request(admin, item),
            handler=HandlerKey("records.update", 999),
            run_at=ALREADY_DUE,
        )
        queued = await raw.execute(lambda: repository.enqueue(future))
        assert await _claim(harness, (HandlerKey("records.update", 1),)) is None
        assert (await _stored(harness, queued.job.id)).attempts == 0

    run_identity_scenario(scenario)


def test_future_job_is_not_claimed_until_due() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        async with harness.database.engine.connect() as connection:
            now = await connection.scalar(select(func.clock_timestamp()))
        assert isinstance(now, datetime)
        queued = await (await harness.container.get(DurableJobs)).enqueue(
            replace(request(admin, item), run_at=now + timedelta(days=1))
        )
        handlers = (queued.job.handler,)
        assert not await pending_jobs(harness.database, handlers)
        assert not await pending_jobs(harness.database, handlers, expected_job=uuid4())
        assert await pending_jobs(
            harness.database, handlers, expected_job=queued.job.id
        )
        assert await _claim(harness, handlers) is None
        await _due(harness, queued.job.id)
        assert await _claim(harness, (queued.job.handler,)) is not None

    run_identity_scenario(scenario)


def test_expired_claim_is_recovered_and_old_epoch_cannot_complete_or_fail() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        queued = await (await harness.container.get(DurableJobs)).enqueue(
            replace(request(admin, item), run_at=ALREADY_DUE)
        )
        first = await _claim(harness, (queued.job.handler,))
        assert first is not None
        await _due(harness, queued.job.id, expire=True)
        second = await _claim(harness, (queued.job.handler,))
        assert second is not None
        assert second.epoch == first.epoch + 1
        assert second.lease_token != first.lease_token
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        repository = await harness.container.get(IJobRepository)
        with pytest.raises(LostLeaseError):
            await raw.execute(lambda: repository.complete(first))
        with pytest.raises(LostLeaseError):
            await raw.execute(
                lambda: repository.fail(first, retryable=True, code="retryable_error")
            )
        result = await (await harness.container.get(WorkerHost)).execute_claim(second)
        assert result.status == "succeeded"
        assert (
            await _stored(harness, queued.job.id)
        ).attempts == EXPECTED_ATTEMPT_COUNT

    run_identity_scenario(scenario)


def test_expiration_at_attempt_limit_becomes_terminal_without_extra_claim() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        queued = await (await harness.container.get(DurableJobs)).enqueue(
            replace(request(admin, item), max_attempts=1, run_at=ALREADY_DUE)
        )
        assert await _claim(harness, (queued.job.handler,)) is not None
        await _due(harness, queued.job.id, expire=True)
        assert await _claim(harness, (queued.job.handler,)) is None
        persisted = await _stored(harness, queued.job.id)
        assert persisted.status == "failed"
        assert persisted.failure_code == "lease_expired"
        assert persisted.attempts == 1

    run_identity_scenario(scenario)


def test_worker_effect_and_checkpoint_survive_container_restart() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        queued = await (await harness.container.get(DurableJobs)).enqueue(
            request(admin, item)
        )
        other = create_container(harness.settings)
        try:
            outcome = await next_job((await other.get(WorkerHost)).once)
            assert outcome.job_id == queued.job.id
            assert outcome.status == "succeeded"
            assert (await (await other.get(RecordReader)).get(OBJECT, item.id)).values[
                "name"
            ] == "Changed"
        finally:
            await other.close()
        assert (await _stored(harness, queued.job.id)).status == "succeeded"
        entries = await history(harness, item.id)
        assert len(entries) == EXPECTED_ATTEMPT_COUNT
        assert nested_value(entries[-1], "context", "origin") == "worker"
        assert nested_value(entries[-1], "context", "effectiveUserId") == str(admin.id)
        assert (await (await harness.container.get(WorkerHost)).once()).status == "idle"

    run_identity_scenario(scenario)


def test_retryable_failure_rolls_back_business_effect_then_success_commits_once() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        handler = ProbeHandler(
            await harness.container.get(AuthorizedRecordCommands), ("retry",)
        )
        queued = await _enqueue_probe(harness, request(admin, item), handler)
        host = await worker(harness, handler)
        assert (await next_job(host.once)).status == "queued"
        assert (
            await (await harness.container.get(RecordReader)).get(OBJECT, item.id)
        ).values["name"] == "Initial"
        assert len(await history(harness, item.id)) == 1
        assert (await host.once()).status == "idle"
        await _due(harness, queued.job.id)
        assert (await next_job(host.once)).status == "succeeded"
        assert len(await history(harness, item.id)) == EXPECTED_ATTEMPT_COUNT
        async with harness.database.engine.connect() as connection:
            outcomes = (
                (
                    await connection.execute(
                        select(attempts.c.outcome)
                        .where(attempts.c.job_id == queued.job.id)
                        .order_by(attempts.c.epoch)
                    )
                )
                .scalars()
                .all()
            )
        assert outcomes == ["retry", "succeeded"]

    run_identity_scenario(scenario)


def test_unknown_exception_is_terminal_and_never_exposes_its_message() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        handler = ProbeHandler(
            await harness.container.get(AuthorizedRecordCommands), ("terminal",)
        )
        queued = await _enqueue_probe(harness, request(admin, item), handler)
        assert (
            await next_job((await worker(harness, handler)).once)
        ).status == "failed"
        current = await _stored(harness, queued.job.id)
        assert current.failure_code == "handler_failed"
        assert current.attempts == 1
        assert len(await history(harness, item.id)) == 1

    run_identity_scenario(scenario)


def test_exhausted_explicit_retries_become_terminal() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        handler = ProbeHandler(
            await harness.container.get(AuthorizedRecordCommands), ("retry", "retry")
        )
        queued = await _enqueue_probe(
            harness, replace(request(admin, item), max_attempts=2), handler
        )
        host = await worker(harness, handler)
        assert (await next_job(host.once)).status == "queued"
        await _due(harness, queued.job.id)
        assert (await next_job(host.once)).status == "failed"
        assert (
            await _stored(harness, queued.job.id)
        ).attempts == EXPECTED_ATTEMPT_COUNT
        assert len(await history(harness, item.id)) == 1

    run_identity_scenario(scenario)


def test_task_cancellation_rolls_back_effect_and_preserves_recoverable_claim() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        handler = ProbeHandler(
            await harness.container.get(AuthorizedRecordCommands), ("hold",)
        )
        queued = await _enqueue_probe(harness, request(admin, item), handler)
        host = await worker(harness, handler)
        task = asyncio.create_task(next_job(host.once))
        try:
            async with asyncio.timeout(5):
                await handler.started.wait()
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        finally:
            if not task.done():
                task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        assert (await _stored(harness, queued.job.id)).status == "running"
        assert len(await history(harness, item.id)) == 1
        await _due(harness, queued.job.id, expire=True)
        assert (await next_job(host.once)).status == "succeeded"
        assert len(await history(harness, item.id)) == EXPECTED_ATTEMPT_COUNT

    run_identity_scenario(scenario)


def test_cancellation_checks_version_and_fences_an_already_committed_claim() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        queued = await (await harness.container.get(DurableJobs)).enqueue(
            replace(request(admin, item), run_at=ALREADY_DUE)
        )
        claim = await _claim(harness, (queued.job.handler,))
        assert claim is not None
        repository = await harness.container.get(IJobRepository)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        with pytest.raises(ExecutionConflictError):
            await raw.execute(
                lambda: repository.cancel(queued.job.id, queued.job.version)
            )
        cancelled = await raw.execute(
            lambda: repository.cancel(queued.job.id, claim.job.version)
        )
        repeated = await raw.execute(
            lambda: repository.cancel(queued.job.id, cancelled.version)
        )
        assert cancelled == repeated
        assert (
            await (await harness.container.get(WorkerHost)).execute_claim(claim)
        ).status == "lease_lost"
        assert len(await history(harness, item.id)) == 1

    run_identity_scenario(scenario)


def test_blocked_effective_user_fails_job_without_business_change() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        administration = await harness.container.get(UserAdministration)
        member = await administration.create(
            admin.id,
            email="member@example.com",
            display_name="Member",
            password=password_value(),
        )
        queued = await (await harness.container.get(DurableJobs)).enqueue(
            replace(request(admin, item), context=context(member.id))
        )
        await administration.set_blocked(
            admin.id, member.id, member.version, blocked=True
        )
        outcome = await next_job((await harness.container.get(WorkerHost)).once)
        assert outcome.status == "failed"
        assert (await _stored(harness, queued.job.id)).failure_code == "access_denied"
        assert len(await history(harness, item.id)) == 1

    run_identity_scenario(scenario)


def test_expected_record_version_conflict_is_terminal_not_automatic_overwrite() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        queued = await (await harness.container.get(DurableJobs)).enqueue(
            request(admin, item)
        )
        commands = await harness.container.get(AuthorizedRecordCommands)
        await commands.update(
            admin.id,
            OBJECT,
            item.id,
            RecordPatch(item.version, item.model_revision, {"name": "Newer edit"}),
        )
        assert (
            await next_job((await harness.container.get(WorkerHost)).once)
        ).status == "failed"
        assert (
            await _stored(harness, queued.job.id)
        ).failure_code == "version_conflict"
        assert (
            await (await harness.container.get(RecordReader)).get(OBJECT, item.id)
        ).values["name"] == "Newer edit"

    run_identity_scenario(scenario)


def test_expired_deadline_after_handler_rolls_back_effect_and_checkpoint() -> None:
    class ExpiringHandler(ProbeHandler):
        def __init__(
            self, commands: AuthorizedRecordCommands, raw: SqlAlchemyUnitOfWork
        ) -> None:
            super().__init__(commands)
            self._raw = raw

        async def execute(
            self, context: ExecutionContext, payload: dict[str, object]
        ) -> None:
            await super().execute(context, payload)
            # Fault injection owns this test's only running job, not a production
            # repair.
            await self._raw.session.execute(
                update(jobs)
                .where(jobs.c.status == "running")
                .values(leased_until=ALREADY_DUE)
            )

    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        handler = ExpiringHandler(
            await harness.container.get(AuthorizedRecordCommands),
            await harness.container.get(SqlAlchemyUnitOfWork),
        )
        queued = await _enqueue_probe(harness, request(admin, item), handler)
        result = await next_job((await worker(harness, handler)).once)
        assert result.status == "lease_lost"
        assert (await _stored(harness, queued.job.id)).status == "running"
        assert len(await history(harness, item.id)) == 1

    run_identity_scenario(scenario)
