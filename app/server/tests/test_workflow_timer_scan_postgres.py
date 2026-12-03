"""Real queue scans: bounded seed, constant warm interval, durable failure cursor."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, time, timedelta, timezone
from typing import TYPE_CHECKING, cast
from unittest.mock import patch
from uuid import uuid4

import pytest
from sqlalchemy import event, func, select, update

from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.execution.i_job_repository import IJobRepository
from mp_crm.core.execution.json_codec import json_object
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.core.workflows.timer_models import TIMER_HANDLER
from mp_crm.orm.execution.tables import jobs
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.definitions import parse_definition
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.storage import identity_table, record_table
from mp_crm.workers.host import LEASE, WorkerHost
from mp_crm.workers.ports import WorkerPorts
from tests.execution_support import OBJECT, document, setup
from tests.test_identity_postgres import run_identity_scenario
from tests.test_workflow_timers_postgres import publish

if TYPE_CHECKING:
    from uuid import UUID

    from sqlalchemy.engine import Connection, ExecutionContext

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


async def seed(
    h: IdentityHarness, count: int, field_type: str = "datetime"
) -> tuple[UUID, str]:
    actor, _ = await setup(h)
    source = document()
    fields = cast("dict[str, object]", source["fields"])
    fields["dueAt"] = {"type": field_type}
    fields["payloadWide"] = {"type": "long_text"}
    fields["unrelated"] = {
        "type": "integer",
        "storage": "virtual",
        "formula": {"enabled": True, "expression": "quantity * 2"},
    }
    registry = await h.container.get(Registry)
    applier = await h.container.get(SchemaApplier)
    now = datetime.now(UTC)
    ids = tuple(uuid4() for _ in range(count))
    async with h.database.engine.begin() as connection:
        await applier.apply_definitions(connection, [parse_definition(source)])
        definition = await registry.get(connection, OBJECT)
        table = record_table(definition)
        await connection.execute(
            identity_table.insert(),
            [
                {
                    "id": value,
                    "object_id": definition.id,
                    "version": 1,
                    "created_at": now,
                    "updated_at": now,
                }
                for value in ids
            ],
        )
        await connection.execute(
            table.insert(),
            [
                {
                    "record_id": value,
                    "name": "Future",
                    "quantity": 1,
                    "dueAt": (now + timedelta(days=30)).date()
                    if field_type == "date"
                    else now + timedelta(days=30),
                    "payloadWide": "x" * 1000,
                }
                for value in ids
            ],
        )
    return actor.id, table.name


async def drain(worker: WorkerHost, maximum: int, *, minimum: int = 0) -> int:
    for count in range(maximum):
        result = await worker.once()
        if result.status == "idle" and count < minimum:
            # A backward wall-clock adjustment can briefly put an immediate
            # continuation ahead of PostgreSQL's next due-job check.
            async with asyncio.timeout(3):
                while result.status == "idle":
                    await asyncio.sleep(0.05)
                    result = await worker.once()
        if result.status == "idle":
            return count
        assert result.status == "succeeded"
    pytest.fail("Timer scan did not drain its bounded queue")


async def wake_scans(h: IdentityHarness) -> None:
    async with h.database.engine.begin() as connection:
        rows = (
            await connection.execute(
                select(jobs.c.id, jobs.c.payload_json).where(
                    jobs.c.handler == TIMER_HANDLER.name, jobs.c.status == "queued"
                )
            )
        ).mappings()
        ids = [
            row["id"]
            for row in rows
            if json_object(str(row["payload_json"])).get("kind") == "scan"
        ]
        await connection.execute(
            update(jobs).where(jobs.c.id.in_(ids)).values(run_at=func.clock_timestamp())
        )


@pytest.mark.parametrize("timer_count", [1, 3])
def test_ten_thousand_future_dates_have_constant_warm_work(timer_count: int) -> None:
    async def scenario(h: IdentityHarness) -> None:
        total = 10_000
        actor, table_name = await seed(h, total)
        for offset in range(timer_count):
            await publish(
                h,
                actor,
                "field_date",
                {
                    "actorId": str(actor),
                    "fieldKey": "dueAt",
                    "offsetSeconds": offset,
                },
            )
        worker = await h.container.get(WorkerHost)
        expected_cold = timer_count * 101
        assert (
            await drain(worker, timer_count * 110, minimum=expected_cold)
            == expected_cold
        )
        async with h.database.engine.connect() as connection:
            before = await connection.scalar(select(func.count()).select_from(jobs))
        assert isinstance(before, int)
        await wake_scans(h)
        statements: list[str] = []

        def capture(
            _conn: Connection,
            _cursor: object,
            statement: str,
            _parameters: object,
            _context: ExecutionContext,
            _many: object,
        ) -> None:
            statements.append(statement)

        event.listen(h.database.engine.sync_engine, "before_cursor_execute", capture)
        try:
            assert (
                await drain(worker, timer_count + 2, minimum=timer_count) == timer_count
            )
        finally:
            event.remove(
                h.database.engine.sync_engine, "before_cursor_execute", capture
            )
        record_reads = [
            sql for sql in statements if table_name in sql and sql.startswith("SELECT")
        ]
        assert len(record_reads) == timer_count
        assert all(
            "count(" not in sql.lower() and "OFFSET" not in sql for sql in record_reads
        )
        assert all(
            '"dueAt"' in sql and '"payloadWide"' not in sql and '"unrelated"' not in sql
            for sql in record_reads
        )
        assert (
            sum(sql.startswith(f"INSERT INTO {jobs.name} ") for sql in statements)
            <= timer_count
        )
        async with h.database.engine.connect() as connection:
            after = await connection.scalar(select(func.count()).select_from(jobs))
        assert after == before + timer_count

    # The cold fixture drains 101 durable jobs for every configured timer.
    run_identity_scenario(scenario, timeout=120)


@pytest.mark.parametrize("failure", ["terminal", "expired_lease"])
def test_failed_scan_keeps_cursor_and_recovers_after_worker_restart(
    failure: str,
) -> None:
    async def scenario(h: IdentityHarness) -> None:
        total = 150
        actor, _ = await seed(h, total)
        await publish(
            h, actor, "field_date", {"actorId": str(actor), "fieldKey": "dueAt"}
        )
        worker = await h.container.get(WorkerHost)
        assert (await worker.once()).status == "succeeded"
        if failure == "terminal":
            with patch.object(
                AuthorizedRecordQueries,
                "scan",
                side_effect=RuntimeError("scan interrupted"),
            ):
                assert (await worker.once()).status == "failed"
        else:
            repository = await h.container.get(IJobRepository)
            uow = await h.container.get(SqlAlchemyUnitOfWork)
            claim = await uow.execute(
                lambda: repository.claim((TIMER_HANDLER,), uuid4(), LEASE)
            )
            assert claim is not None
            async with h.database.engine.begin() as connection:
                await connection.execute(
                    update(jobs)
                    .where(jobs.c.id == claim.job.id)
                    .values(
                        attempts=jobs.c.max_attempts,
                        leased_until=func.clock_timestamp() - timedelta(seconds=1),
                    )
                )
            assert (await worker.once()).status == "idle"
        await wake_scans(h)
        restarted = WorkerHost(await h.container.get(WorkerPorts))
        assert await drain(restarted, 5) == 1
        async with h.database.engine.connect() as connection:
            payloads = (
                await connection.execute(
                    select(jobs.c.payload_json).where(
                        jobs.c.handler == TIMER_HANDLER.name
                    )
                )
            ).scalars()
            occurrences = [
                json_object(str(item))
                for item in payloads
                if json_object(str(item)).get("kind") == "field_date"
            ]
        assert len(occurrences) == total
        assert len({item["recordId"] for item in occurrences}) == total

    run_identity_scenario(scenario)


@pytest.mark.parametrize("field_type", ["date", "datetime"])
def test_date_entering_previous_lookahead_is_reconciled(field_type: str) -> None:
    async def scenario(h: IdentityHarness) -> None:
        actor, _ = await seed(h, 2, field_type)
        now = datetime.now(UTC).replace(microsecond=0)
        desired = now + timedelta(seconds=30)
        zone = timezone(timedelta(hours=3))
        local_day = now.astimezone(zone).date() + timedelta(days=1)
        midnight = datetime.combine(local_day, time.min, zone).astimezone(UTC)
        offset = (
            int((desired - midnight).total_seconds()) if field_type == "date" else 0
        )
        workflow = await publish(
            h,
            actor,
            "field_date",
            {
                "actorId": str(actor),
                "fieldKey": "dueAt",
                "offsetSeconds": offset,
                "timezoneOffsetMinutes": 180,
            },
        )
        worker = await h.container.get(WorkerHost)
        assert await drain(worker, 5) == 1
        await wake_scans(h)
        assert await drain(worker, 5) == 1
        # Simulate a change with suppressed automation after lookahead was read.
        registry = await h.container.get(Registry)
        async with h.database.engine.begin() as connection:
            table = record_table(await registry.get(connection, OBJECT))
            record_id = await connection.scalar(
                select(table.c.record_id).where(table.c.dueAt.is_not(None)).limit(1)
            )
            await connection.execute(
                update(table)
                .where(table.c.record_id == record_id)
                .values(dueAt=local_day if field_type == "date" else desired)
            )
        await wake_scans(h)
        assert await drain(worker, 5) == 1
        async with h.database.engine.begin() as connection:
            rows = (
                await connection.execute(
                    select(jobs.c.id, jobs.c.payload_json).where(
                        jobs.c.handler == TIMER_HANDLER.name
                    )
                )
            ).mappings()
            due = [
                row["id"]
                for row in rows
                if json_object(str(row["payload_json"])).get("scheduledAt")
                == desired.isoformat()
            ]
            assert len(due) == 1
            await connection.execute(
                update(jobs)
                .where(jobs.c.id.in_(due))
                .values(run_at=func.clock_timestamp())
            )
        await drain(worker, 10)
        runs = await (await h.container.get(WorkflowExecutions)).page(actor, workflow)
        assert len(runs) == 1
        assert runs[0]["status"] == "succeeded"
        assert runs[0]["result"] == desired.isoformat()

    run_identity_scenario(scenario)
