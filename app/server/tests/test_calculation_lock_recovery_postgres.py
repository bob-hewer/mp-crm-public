"""Measured busy-pool cancellation and visible PostgreSQL deadlock recovery."""

from __future__ import annotations

import asyncio
from decimal import Decimal
from time import perf_counter, process_time
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest
from psycopg import Error as PostgresError
from sqlalchemy import func, select
from sqlalchemy.exc import DBAPIError
from sqlalchemy.pool import AsyncAdaptedQueuePool

from mp_crm.bootstrap.container import create_container
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.orm.calculations.operation_locks import lock_statement
from mp_crm.orm.database import Database
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.operation_scope import record_operation, record_target
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.models import RecordReference
from tests.test_calculation_target_locks_postgres import (
    target_lock_case,
    wait_for_advisory,
)
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from collections.abc import Callable

    from mp_crm.records.models import RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
CRITICAL_UPDATES = 100


def test_critical_section_wall_and_cpu_over_repeated_real_rollup_writes(
    record_property: Callable[[str, object], None],
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await target_lock_case(harness)
        item = case.items[0]
        parent_before = await case.reader.get("CalcProject", case.projects[0].id)

        async def operation() -> None:
            current = item
            started, cpu_started = perf_counter(), process_time()
            for index in range(CRITICAL_UPDATES):
                current = await case.writer.update(
                    "CalcItem", item.id, current.version, {"amount": str(index + 2)}
                )
            record_property("critical_batch_work_count", CRITICAL_UPDATES)
            record_property("critical_batch_wall_ms", (perf_counter() - started) * 1000)
            record_property(
                "critical_batch_process_cpu_ms", (process_time() - cpu_started) * 1000
            )
            assert current.version == item.version + CRITICAL_UPDATES

        with (
            record_operation(frozenset({"CalcItem"})),
            record_target(
                RecordReference("CalcItem", item.id), fields=frozenset({"amount"})
            ),
        ):
            await case.uow.execute(operation)
        parent_after = await case.reader.get("CalcProject", parent_before.id)
        assert parent_after.version == parent_before.version + CRITICAL_UPDATES
        assert parent_after.values["total"] == Decimal(CRITICAL_UPDATES + 1)

    run_identity_scenario(scenario)


def test_pool_wait_and_cancel_recover_independent_capacity(
    record_property: Callable[[str, object], None],
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await target_lock_case(harness)
        limited = create_container(
            harness.settings.model_copy(
                update={
                    "database_pool_size": 2,
                    "database_max_overflow": 0,
                    "database_pool_timeout_seconds": 2,
                }
            )
        )
        entered, release = asyncio.Event(), asyncio.Event()
        try:
            writer = await limited.get(RecordWriter)
            uow = await limited.get(IUnitOfWork)
            database = await limited.get(Database)
            pool = database.engine.pool
            assert isinstance(pool, AsyncAdaptedQueuePool)
            first, second = case.items

            async def hold() -> None:
                async def operation() -> None:
                    started, cpu_started = perf_counter(), process_time()
                    await writer.update(
                        "CalcItem", first.id, first.version, {"amount": "10"}
                    )
                    record_property(
                        "critical_operation_wall_ms", (perf_counter() - started) * 1000
                    )
                    record_property(
                        "critical_operation_process_cpu_ms",
                        (process_time() - cpu_started) * 1000,
                    )
                    entered.set()
                    await release.wait()

                with (
                    record_operation(frozenset({"CalcItem"})),
                    record_target(
                        RecordReference("CalcItem", first.id),
                        fields=frozenset({"amount"}),
                    ),
                ):
                    await uow.execute(operation)

            held = asyncio.create_task(hold())
            blocked: asyncio.Task[RecordResult] | None = None
            independent: asyncio.Task[RecordResult] | None = None
            try:
                await asyncio.wait_for(entered.wait(), timeout=5)
                blocked = asyncio.create_task(
                    writer.update("CalcItem", first.id, first.version, {"amount": "30"})
                )
                await wait_for_advisory(harness)
                assert pool.checkedout() == 2  # noqa: PLR2004 - two-slot fixture.
                started = perf_counter()
                independent = asyncio.create_task(
                    writer.update(
                        "CalcItem", second.id, second.version, {"amount": "20"}
                    )
                )
                done, _ = await asyncio.wait((independent,), timeout=0.1)
                assert not done
                blocked.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await blocked
                result = await asyncio.wait_for(independent, timeout=2)
                record_property(
                    "saturated_pool_operation_wall_ms",
                    (perf_counter() - started) * 1000,
                )
                assert result.values["amount"] == Decimal(20)
                assert not held.done()
            finally:
                release.set()
                await asyncio.gather(
                    held,
                    *(task for task in (blocked, independent) if task is not None),
                    return_exceptions=True,
                )
            assert pool.checkedout() == 0
            assert (await case.reader.get("CalcProject", case.projects[0].id)).values[
                "total"
            ] == Decimal(10)
        finally:
            await limited.close()

    run_identity_scenario(scenario)


def test_deadlock_is_observable_and_ordered_retry_succeeds(
    caplog: pytest.LogCaptureFixture,
    record_property: Callable[[str, object], None],
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        keys = sorted(
            [int.from_bytes(uuid4().bytes[:8], signed=True) for _ in range(2)]
        )
        entered: asyncio.Queue[None] = asyncio.Queue()
        proceed = asyncio.Event()

        async def participant(order: list[int]) -> str:
            async def operation() -> None:
                await lock_statement(
                    raw.session,
                    select(func.pg_advisory_xact_lock(order[0])),
                    kind="probe",
                )
                entered.put_nowait(None)
                await proceed.wait()
                await lock_statement(
                    raw.session,
                    select(func.pg_advisory_xact_lock(order[1])),
                    kind="probe",
                )

            try:
                await raw.execute(operation)
            except DBAPIError as error:
                return (
                    error.orig.sqlstate or "unknown"
                    if isinstance(error.orig, PostgresError)
                    else "unknown"
                )
            return "committed"

        first = asyncio.create_task(participant(keys))
        second = asyncio.create_task(participant(list(reversed(keys))))
        try:
            for _ in range(2):
                await asyncio.wait_for(entered.get(), timeout=2)
        finally:
            proceed.set()
        started = perf_counter()
        results = await asyncio.gather(first, second)
        record_property("deadlock_detection_wall_ms", (perf_counter() - started) * 1000)
        assert sorted(results) == ["40P01", "committed"]
        assert any(
            record.__dict__.get("sqlstate") == "40P01"
            and record.__dict__.get("lock_kind") == "probe"
            for record in caplog.records
        )

        async def ordered_retry() -> None:
            for key in keys:
                await lock_statement(
                    raw.session, select(func.pg_advisory_xact_lock(key)), kind="retry"
                )

        await raw.execute(ordered_retry)

    run_identity_scenario(scenario)
