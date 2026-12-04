"""Concurrent pending requests coalesce; a started scan retains a dirty follow-up."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest
from sqlalchemy import func, select, update

from mp_crm.core.execution.context import ExecutionContext, execution_context
from mp_crm.orm.calculations.deferred import defer_fields, pending_calculations
from mp_crm.orm.execution.tables import jobs
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.registry import Registry
from mp_crm.workers.host import WorkerHost
from tests.execution_support import ExpectedRollbackError, next_job
from tests.test_calculations_metadata import relation_documents
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_burst_rollback_and_started_scan_followup() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor = await harness.bootstrap()
        await apply_test_definitions(harness, relation_documents())
        registry = await harness.container.get(Registry)
        uow = await harness.container.get(SqlAlchemyUnitOfWork)

        async def request(*, rollback: bool = False) -> None:
            async def operation() -> None:
                catalogue = await registry.catalogue(uow.session)
                await defer_fields(
                    uow.session, catalogue, frozenset({("CalcProject", "total")})
                )
                if rollback:
                    raise ExpectedRollbackError

            with execution_context(ExecutionContext(actor.id, actor.id, uuid4())):
                await uow.execute(operation)

        with pytest.raises(ExpectedRollbackError):
            await request(rollback=True)
        async with harness.database.engine.connect() as connection:
            assert await connection.scalar(select(func.count()).select_from(jobs)) == 0
        await asyncio.gather(*(request() for _ in range(50)))
        async with harness.database.engine.begin() as connection:
            [first] = (await connection.execute(select(jobs.c.id))).scalars()
            # Checkpoint returns to queued and resets attempts, but not epoch.
            await connection.execute(
                update(jobs).where(jobs.c.id == first).values(epoch=1)
            )
        await asyncio.gather(*(request() for _ in range(50)))
        async with harness.database.engine.connect() as connection:
            assert await connection.scalar(select(func.count()).select_from(jobs)) == 2  # noqa: PLR2004
        worker = await harness.container.get(WorkerHost)
        assert (await next_job(worker.once)).status == "succeeded"
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(func.count()).select_from(pending_calculations)
                )
                == 1
            )
        assert (await next_job(worker.once)).status == "succeeded"
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(func.count()).select_from(pending_calculations)
                )
                == 0
            )

    run_identity_scenario(scenario)
