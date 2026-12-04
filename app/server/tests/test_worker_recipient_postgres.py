"""Durable origin admission skips a backlog, fences races and survives expiry."""

from __future__ import annotations

import asyncio
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest
from sqlalchemy import select, update

from mp_crm.core.execution.i_job_repository import IJobRepository
from mp_crm.core.execution.models import HandlerKey, JobRequest
from mp_crm.core.execution.routing import recipient_key
from mp_crm.orm.execution.schema import ExecutionSchema
from mp_crm.orm.execution.tables import SCHEMA_REVISION, jobs, marker
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.workers.host import LEASE
from tests.execution_support import context, setup
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from mp_crm.core.execution.models import JobClaim
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
HANDLER = HandlerKey("test.external", 1)


def test_concurrent_claims_skip_busy_origin_and_expired_lease_recovers() -> None:
    async def scenario(h: IdentityHarness) -> None:
        actor, _ = await setup(h)
        repository = await h.container.get(IJobRepository)
        uow = await h.container.get(SqlAlchemyUnitOfWork)
        # Both origins must already be due throughout the race, with all slow
        # jobs ahead of the healthy origin regardless of wall-clock adjustments.
        due = datetime(2024, 1, 1, tzinfo=UTC)
        slow = JobRequest(
            HANDLER,
            {},
            context(actor.id),
            run_at=due,
            recipient_key=recipient_key("https://slow.test/a"),
        )
        healthy = replace(
            slow,
            run_at=due + timedelta(seconds=1),
            recipient_key=recipient_key("https://healthy.test/b"),
        )
        queued = await uow.execute(lambda: repository.enqueue_many(tuple([slow] * 300)))
        queued += (await uow.execute(lambda: repository.enqueue(healthy)),)

        async def claim() -> JobClaim | None:
            return await uow.execute(
                lambda: repository.claim((HANDLER,), uuid4(), LEASE, fair=True)
            )

        backlog = sorted(item.job.id for item in queued[:-1])
        claims = [
            value
            for value in await asyncio.gather(*(claim() for _ in range(4)))
            if value is not None
        ]
        assert sorted(value.job.id for value in claims) == sorted(
            [backlog[0], queued[-1].job.id]
        )
        first = next(value for value in claims if value.job.id == backlog[0])
        fast = next(value for value in claims if value.job.id == queued[-1].job.id)
        await uow.execute(lambda: repository.complete(fast))
        assert await claim() is None
        async with h.database.engine.begin() as connection:
            await connection.execute(
                update(jobs).where(jobs.c.id == first.job.id).values(leased_until=due)
            )
        recovered = await claim()
        assert recovered is not None
        assert recovered.job.id == first.job.id
        assert recovered.epoch == first.epoch + 1
        await uow.execute(lambda: repository.complete(recovered))
        following = await claim()
        assert following is not None
        assert following.job.id == backlog[1]

    run_identity_scenario(scenario)


def test_execution_schema_verification_preserves_queued_jobs() -> None:
    async def scenario(h: IdentityHarness) -> None:
        actor, _ = await setup(h)
        repository = await h.container.get(IJobRepository)
        uow = await h.container.get(SqlAlchemyUnitOfWork)
        queued = await uow.execute(
            lambda: repository.enqueue(JobRequest(HANDLER, {}, context(actor.id)))
        )
        async with h.database.engine.begin() as connection:
            assert not await ExecutionSchema.install(connection)
            assert await connection.scalar(select(marker.c.revision)) == SCHEMA_REVISION
            row = (
                (
                    await connection.execute(
                        select(jobs).where(jobs.c.id == queued.job.id)
                    )
                )
                .mappings()
                .one()
            )
            assert row["status"] == "queued"
            assert row["recipient_key"] is None

    run_identity_scenario(scenario)
