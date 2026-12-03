"""Collection snapshots start after publication and release every session gate."""

from __future__ import annotations

import asyncio
from decimal import Decimal
from typing import TYPE_CHECKING

import pytest
from sqlalchemy import func, select, text

from mp_crm.core.contracts import IUnitOfWork
from mp_crm.orm.calculations.locking import CALCULATION_LOCK
from mp_crm.orm.calculations.read_snapshot import snapshot_session
from mp_crm.orm.identity.tables import ADMINISTRATION_LOCK
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.operation_scope import record_operation
from mp_crm.records.reader import RecordReader
from mp_crm.records.writer import RecordWriter
from tests.test_calculations_metadata import relation_documents
from tests.test_calculations_postgres import apply_test_definitions, set_test_project
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
_PUBLISHED_VALUE = 2


def test_snapshot_starts_after_waiting_for_publication() -> None:
    async def scenario(h: IdentityHarness) -> None:
        engine = h.database.engine
        async with engine.begin() as connection:
            await connection.execute(
                text("CREATE TABLE snapshot_probe (value integer)")
            )
            await connection.execute(text("INSERT INTO snapshot_probe VALUES (1)"))
        started = asyncio.Event()

        async def read() -> int:
            started.set()
            async with (
                snapshot_session(h.database.session_factory, engine, None) as session,
                session.begin(),
            ):
                assert (
                    await session.scalar(text("SHOW transaction_isolation"))
                    == "repeatable read"
                )
                value = await session.scalar(text("SELECT value FROM snapshot_probe"))
                assert isinstance(value, int)
                return value

        async with engine.begin() as publication:
            await publication.execute(
                select(func.pg_advisory_xact_lock(CALCULATION_LOCK))
            )
            task = asyncio.create_task(read())
            await started.wait()
            # Prove the reader has reached its wait, not merely been scheduled.
            waiting = 0
            for _ in range(100):
                waiting = await publication.scalar(
                    text(
                        "SELECT count(*) FROM pg_locks WHERE locktype='advisory' "
                        "AND NOT granted AND database=(SELECT oid FROM pg_database "
                        "WHERE datname=current_database())"
                    )
                )
                if waiting:
                    break
                await asyncio.sleep(0.01)
            assert waiting
            await publication.execute(text("UPDATE snapshot_probe SET value=2"))
        assert await asyncio.wait_for(task, 3) == _PUBLISHED_VALUE
        async with engine.connect() as connection:
            assert (
                await connection.scalar(text("SHOW transaction_isolation"))
                == "read committed"
            )

    run_identity_scenario(scenario)


@pytest.mark.parametrize("failure", ["rollback", "cancel", "waiting_cancel"])
def test_snapshot_failure_releases_session_gates(failure: str) -> None:
    async def scenario(h: IdentityHarness) -> None:
        entered = asyncio.Event()
        engine = h.database.engine

        async def operation() -> None:
            async with (
                snapshot_session(h.database.session_factory, engine, None) as session,
                session.begin(),
            ):
                await session.execute(text("SELECT 1"))
                entered.set()
                if failure == "rollback":
                    raise ValueError
                await asyncio.Event().wait()

        if failure == "waiting_cancel":
            async with engine.begin() as blocker:
                # Reader takes CALC first and then waits for IAM; cancellation
                # must also release that already acquired session CALC gate.
                await blocker.execute(
                    select(func.pg_advisory_xact_lock(ADMINISTRATION_LOCK))
                )
                task = asyncio.create_task(operation())
                await asyncio.sleep(0.05)
                task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await task
        else:
            task = asyncio.create_task(operation())
            await asyncio.wait_for(entered.wait(), 3)
            if failure == "cancel":
                task.cancel()
            with pytest.raises(
                ValueError if failure == "rollback" else asyncio.CancelledError
            ):
                await task
        async with engine.begin() as connection:
            for key in (CALCULATION_LOCK, ADMINISTRATION_LOCK):
                assert await connection.scalar(
                    select(func.pg_try_advisory_xact_lock(key))
                )
            assert (
                await connection.scalar(text("SHOW transaction_isolation"))
                == "read committed"
            )

    run_identity_scenario(scenario)


@pytest.mark.parametrize("mutation", ["scalar", "relation"])
def test_collection_rollups_keep_one_snapshot_while_related_write_commits(
    mutation: str,
) -> None:
    async def scenario(h: IdentityHarness) -> None:
        admin = await h.bootstrap()
        await apply_test_definitions(h, relation_documents())
        writer = await h.container.get(RecordWriter)
        reader = await h.container.get(RecordReader)
        uow = await h.container.get(IUnitOfWork)
        raw = await h.container.get(SqlAlchemyUnitOfWork)
        project = await writer.create("CalcProject", {"name": "P"})
        item = await writer.create(
            "CalcItem", {"name": "I", "amount": "10", "status": "paid"}
        )
        item = await set_test_project(h, admin.id, item, project)
        entered, release = asyncio.Event(), asyncio.Event()

        async def read() -> None:
            async def operation() -> None:
                assert await reader.count("CalcProject") == 1
                before = await reader.list("CalcProject", 10, 0)
                assert before[0].values["total"] == Decimal(10)
                assert before[0].values["paidTotal"] == Decimal(10)
                assert not await raw.session.scalar(
                    text(
                        "SELECT count(*) FROM pg_locks WHERE pid=pg_backend_pid() "
                        "AND locktype='relation' AND mode='ShareLock'"
                    )
                )
                entered.set()
                await release.wait()
                assert await reader.count("CalcProject") == len(before)
                assert await reader.list("CalcProject", 10, 0) == before

            with record_operation(frozenset({"CalcProject"})):
                await uow.execute(operation, read=True)

        held = asyncio.create_task(read())
        try:
            await asyncio.wait_for(entered.wait(), 3)
            # This is the same calculation component, including a live rollup.
            with record_operation(frozenset({"CalcItem"})):
                operation = (
                    writer.update("CalcItem", item.id, item.version, {"amount": "20"})
                    if mutation == "scalar"
                    else set_test_project(h, admin.id, item, None)
                )
                await asyncio.wait_for(operation, 3)
        finally:
            release.set()
            await held
        after = await reader.get("CalcProject", project.id)
        expected = Decimal(20) if mutation == "scalar" else Decimal(0)
        assert after.values["total"] == expected
        assert after.values["paidTotal"] == expected

    run_identity_scenario(scenario)
