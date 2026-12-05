"""Real session presence, epoch admission and transaction fencing under owner loss."""

from __future__ import annotations

import asyncio
from dataclasses import replace
from typing import TYPE_CHECKING
from unittest.mock import patch

import psycopg
import pytest
from sqlalchemy import event, func, select, text
from sqlalchemy.exc import SQLAlchemyError

from mp_crm.core.access.operation_state import (
    AccessOperationState,
    prepared_access_scope,
)
from mp_crm.core.execution.errors import RuntimeNotReadyError
from mp_crm.core.execution.profiling import request_profile
from mp_crm.orm.execution.runtime_admission import PRESENCE_KEY, RuntimeAdmission
from mp_crm.orm.execution.tables import runtime_state
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.operation_scope import record_operation
from tests.prepared_cache_support import capture_request_sql
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from sqlalchemy.engine import Connection, ExecutionContext
    from sqlalchemy.sql.elements import TextClause

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_concurrent_prepared_processes_share_epoch_until_all_presence_ends() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        first = RuntimeAdmission(harness.database.engine, capacity=5)
        second = RuntimeAdmission(harness.database.engine, capacity=5)
        later = RuntimeAdmission(harness.database.engine, capacity=5)
        try:
            left, right = await asyncio.gather(first.start(), second.start())
            assert left.generation == right.generation == 1
            assert left.ready_at == right.ready_at
            assert left.owner_pid != right.owner_pid
            async with harness.database.engine.begin() as connection:
                await first.validate(connection)
                locks = (
                    await connection.execute(
                        text(
                            "SELECT pid,mode,count(*) FROM pg_locks "
                            "WHERE locktype='advisory' AND objid=CAST(:key AS oid) "
                            "AND objsubid=2 AND classid=CAST(:namespace AS oid) "
                            "GROUP BY pid,mode"
                        ),
                        {"key": PRESENCE_KEY, "namespace": left.namespace & 0xFFFFFFFF},
                    )
                ).all()
                assert {(row.pid, row.mode, row.count) for row in locks} == {
                    (left.owner_pid, "ShareLock", 1),
                    (right.owner_pid, "ShareLock", 1),
                }
            await first.close()
            joined = await later.start()
            assert joined.generation == right.generation
            assert joined.ready_at == right.ready_at
        finally:
            await asyncio.gather(first.close(), second.close(), later.close())
        standalone = RuntimeAdmission(harness.database.engine, capacity=5)
        try:
            restarted = await standalone.start()
            assert restarted.generation == right.generation + 1
            assert restarted.ready_at > right.ready_at
        finally:
            await standalone.close()

    run_identity_scenario(scenario)


def test_new_epoch_waits_for_admitted_transaction_then_old_ticket_fails() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        first = RuntimeAdmission(harness.database.engine, capacity=5)
        replacement = RuntimeAdmission(harness.database.engine, capacity=5)
        ticket = await first.start()
        uow = SqlAlchemyUnitOfWork(
            harness.database.session_factory, before_operation=first.validate
        )
        admitted, release = asyncio.Event(), asyncio.Event()

        async def operation() -> None:
            admitted.set()
            await release.wait()

        task = asyncio.create_task(uow.execute(operation))
        new: asyncio.Task[object] | None = None
        try:
            await admitted.wait()
            async with harness.database.engine.begin() as connection:
                assert await connection.scalar(
                    select(func.pg_terminate_backend(ticket.owner_pid))
                )
            new = asyncio.create_task(replacement.start())
            with pytest.raises(TimeoutError):
                await asyncio.wait_for(asyncio.shield(new), timeout=0.1)
            release.set()
            await task
            await new
            assert replacement.ticket.generation == ticket.generation + 1
            with pytest.raises(RuntimeNotReadyError):
                await uow.execute(operation)
            assert not first.ready
        finally:
            release.set()
            await asyncio.gather(
                task, *((new,) if new is not None else ()), return_exceptions=True
            )
            await first.close()
            await replacement.close()

    run_identity_scenario(scenario)


def test_forged_backend_start_and_missing_presence_cannot_admit_work() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        first = RuntimeAdmission(harness.database.engine, capacity=5)
        other = RuntimeAdmission(harness.database.engine, capacity=5)
        ticket, second = await asyncio.gather(first.start(), other.start())
        try:
            wrong = replace(ticket, owner_pid=second.owner_pid)
            with patch.object(first, "_ticket", wrong):
                async with harness.database.engine.begin() as connection:
                    with pytest.raises(RuntimeNotReadyError):
                        await first.validate(connection)
            assert not first.ready
        finally:
            await first.close()
            await other.close()

    run_identity_scenario(scenario)


def test_monitor_marks_owner_loss_fatal_without_reconnection() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        owner = RuntimeAdmission(harness.database.engine, capacity=5)
        lost = asyncio.Event()
        ticket = await owner.start(lost.set)
        monitor = asyncio.create_task(owner.monitor())
        try:
            async with harness.database.engine.begin() as connection:
                await connection.execute(
                    select(func.pg_terminate_backend(ticket.owner_pid))
                )
            await asyncio.wait_for(lost.wait(), timeout=3)
            await monitor
            assert not owner.ready
            with pytest.raises(RuntimeNotReadyError):
                await owner.start()
            async with harness.database.engine.connect() as connection:
                assert (
                    await connection.scalar(select(runtime_state.c.generation))
                    == ticket.generation
                )
        finally:
            monitor.cancel()
            await asyncio.gather(monitor, return_exceptions=True)
            await owner.close()

    run_identity_scenario(scenario)


def test_slow_healthy_owner_probe_preserves_admission() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        owner = RuntimeAdmission(harness.database.engine, capacity=5)
        lost = asyncio.Event()
        completed = asyncio.Event()
        ticket = await owner.start(lost.set)

        statement_with_delay = "SELECT 1 FROM pg_sleep(1.25)"

        def slow_probe(statement: str) -> TextClause:
            return text(statement_with_delay if statement == "SELECT 1" else statement)

        def after_probe(
            _connection: Connection,
            _cursor: object,
            statement: str,
            _parameters: object,
            _context: ExecutionContext,
            _executemany: bool,  # noqa: FBT001 - SQLAlchemy event signature
        ) -> None:
            if statement == statement_with_delay:
                completed.set()

        engine = harness.database.engine.sync_engine
        event.listen(engine, "after_cursor_execute", after_probe)
        try:
            with patch(
                "mp_crm.orm.execution.runtime_admission.text",
                side_effect=slow_probe,
            ):
                monitor = asyncio.create_task(owner.monitor())
                try:
                    await asyncio.wait_for(completed.wait(), timeout=6)
                    assert owner.ready
                    assert not lost.is_set()
                    assert owner.ticket == ticket

                    async with harness.database.engine.begin() as connection:
                        await owner.validate(connection)
                finally:
                    monitor.cancel()
                    await asyncio.gather(monitor, return_exceptions=True)
        finally:
            event.remove(engine, "after_cursor_execute", after_probe)
            await owner.close()

    run_identity_scenario(scenario)


def test_insufficient_pool_capacity_fails_before_owner_checkout() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        owner = RuntimeAdmission(harness.database.engine, capacity=1)
        with pytest.raises(ValueError, match="capacity"):
            await owner.start()
        assert not owner.ready
        await owner.close()

    run_identity_scenario(scenario)


def test_owner_killed_before_admission_commit_leaves_no_epoch_or_presence() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        owner = RuntimeAdmission(harness.database.engine, capacity=5)
        killed: list[int] = []
        url = harness.settings.database_url.get_secret_value().replace(
            "postgresql+psycopg://", "postgresql://", 1
        )

        def kill_after_insert(
            connection: Connection,
            _cursor: object,
            statement: str,
            _parameters: object,
            _context: ExecutionContext,
            _executemany: bool,  # noqa: FBT001 - SQLAlchemy event signature
        ) -> None:
            if not statement.startswith("INSERT INTO mp_execution_runtime"):
                return
            pid = connection.exec_driver_sql("SELECT pg_backend_pid()").scalar_one()
            assert isinstance(pid, int)
            with psycopg.connect(url, autocommit=True) as killer:
                assert killer.execute(
                    "SELECT pg_terminate_backend(%s)", (pid,)
                ).fetchone() == (True,)
            killed.append(pid)

        engine = harness.database.engine.sync_engine
        event.listen(engine, "after_cursor_execute", kill_after_insert)
        try:
            with pytest.raises(SQLAlchemyError):
                await owner.start()
            assert len(killed) == 1
            assert not owner.ready
        finally:
            event.remove(engine, "after_cursor_execute", kill_after_insert)
            await owner.close()
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(select(func.count()).select_from(runtime_state))
                == 0
            )
            assert (
                await connection.scalar(
                    text("SELECT count(*) FROM pg_locks WHERE pid=:pid"),
                    {"pid": killed[0]},
                )
                == 0
            )
        replacement = RuntimeAdmission(harness.database.engine, capacity=5)
        try:
            assert (await replacement.start()).generation == 1
        finally:
            await replacement.close()

    run_identity_scenario(scenario)


def test_prepared_reads_remain_sql_free_but_writes_cannot_skip_epoch_fence() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        runtime = RuntimeAdmission(harness.database.engine, capacity=5)
        ticket = await runtime.start()
        uow = SqlAlchemyUnitOfWork(
            harness.database.session_factory,
            before_operation=runtime.validate,
            before_prepared_read=runtime.require_ready,
        )
        calls: list[str] = []

        async def operation() -> None:
            calls.append("called")

        try:
            with (
                prepared_access_scope(AccessOperationState()),
                record_operation(frozenset()),
                capture_request_sql(),
                request_profile() as profile,
            ):
                await uow.execute(operation, read=True)
                assert not profile.sql
                async with harness.database.engine.begin() as connection:
                    assert await connection.scalar(
                        select(func.pg_terminate_backend(ticket.owner_pid))
                    )
                with pytest.raises(RuntimeNotReadyError):
                    await uow.execute(operation)
                with pytest.raises(RuntimeNotReadyError):
                    await uow.execute(operation, read=True)
                assert calls == ["called"]
        finally:
            await runtime.close()

    run_identity_scenario(scenario)
