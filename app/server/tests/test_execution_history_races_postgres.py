"""Server-side snapshot race and query plans over retained replay barriers."""

from __future__ import annotations

import asyncio
import json
from datetime import timedelta
from pathlib import Path
from typing import TYPE_CHECKING, cast

import pytest
from sqlalchemy import String, event, func, insert, select, text, true, update

from mp_crm.core.execution.durable_jobs import DurableJobs
from mp_crm.core.execution.i_job_repository import IJobRepository
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.orm.execution.history_retention import ExecutionHistoryRetention
from mp_crm.orm.execution.tables import jobs
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.orm.workflows.tables import runs
from mp_crm.workers.history_cleanup import ExecutionHistoryCleanupWorker
from mp_crm.workers.host import WorkerHost
from tests.execution_support import request, setup
from tests.test_execution_history_retention_postgres import age_jobs
from tests.test_identity_postgres import run_identity_scenario
from tests.test_workflow_runtime_postgres import finish, publish

if TYPE_CHECKING:
    from uuid import UUID

    from sqlalchemy import Connection, Table
    from sqlalchemy.engine.interfaces import DBAPICursor, ExecutionContext
    from sqlalchemy.ext.asyncio import AsyncConnection
    from sqlalchemy.sql.elements import ColumnElement

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
PLAN_ROWS = 10_000
RACE_LOCK = 71092026101790


async def wait_for_gate(connection: AsyncConnection, gate_pid: int) -> None:
    async def blocked() -> None:
        while not await connection.scalar(  # noqa: ASYNC110 - observe PostgreSQL lock state.
            text(
                "SELECT EXISTS(SELECT 1 FROM pg_locks waiting JOIN pg_locks held "
                "USING (locktype,database,classid,objid,objsubid) WHERE "
                "held.pid=:pid AND held.granted AND NOT waiting.granted)"
            ),
            {"pid": gate_pid},
        ):
            await asyncio.sleep(0.01)

    await asyncio.wait_for(blocked(), 10)


def test_retry_committed_after_snapshot_cannot_retire_a_now_queued_job() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, item = await setup(harness)
        job = (
            await (await harness.container.get(DurableJobs)).enqueue(
                request(actor, item)
            )
        ).job
        await age_jobs(harness, (job.id,))
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(jobs).where(jobs.c.id == job.id).values(status="failed")
            )
            await connection.execute(
                text(
                    "CREATE FUNCTION retention_pause(value uuid) RETURNS uuid "
                    "LANGUAGE plpgsql AS $$ BEGIN PERFORM "
                    f"pg_advisory_xact_lock({RACE_LOCK}); RETURN value; END $$"
                )
            )
        uow = await harness.container.get(SqlAlchemyUnitOfWork)
        repo = await harness.container.get(IJobRepository)

        def pause_before_row_lock(
            _connection: Connection,
            _cursor: DBAPICursor,
            statement: str,
            parameters: object,
            _context: ExecutionContext,
            _many: bool,  # noqa: FBT001 - SQLAlchemy callback.
        ) -> tuple[str, object]:
            if (
                statement.startswith("SELECT mp_durable_job.id")
                and "FOR UPDATE SKIP LOCKED" in statement
            ):
                statement = statement.replace(
                    "WHERE ",
                    "WHERE retention_pause(mp_durable_job.id) IS NOT NULL AND ",
                    1,
                )
            return statement, parameters

        engine = harness.database.engine.sync_engine
        event.listen(
            engine, "before_cursor_execute", pause_before_row_lock, retval=True
        )
        async with harness.database.engine.connect() as gate:
            gate_pid = await gate.scalar(select(func.pg_backend_pid()))
            assert isinstance(gate_pid, int)
            await gate.execute(select(func.pg_advisory_lock(RACE_LOCK)))
            cleanup = asyncio.create_task(
                uow.execute(ExecutionHistoryRetention(uow).purge_expired)
            )
            try:
                await wait_for_gate(gate, gate_pid)
                # PostgreSQL already took the cleanup snapshot. Its row lock
                # has not yet been acquired; retry can commit the same tuple.
                updated = await asyncio.wait_for(
                    uow.execute(lambda: repo.retry(job.id, 1)), 5
                )
                assert updated.status == "queued"
                await gate.execute(select(func.pg_advisory_unlock(RACE_LOCK)))
                assert await asyncio.wait_for(cleanup, 10) == 0
            finally:
                await gate.execute(select(func.pg_advisory_unlock(RACE_LOCK)))
                if not cleanup.done():
                    cleanup.cancel()
                await asyncio.gather(cleanup, return_exceptions=True)
                event.remove(engine, "before_cursor_execute", pause_before_row_lock)
        stored = await uow.execute(lambda: repo.get(job.id), read=True)
        assert stored.status == "queued"
        assert stored.history_purged_at is None
        assert stored.payload_json != "{}"

    run_identity_scenario(scenario, timeout=60)


async def clone_barriers(
    connection: AsyncConnection, table: Table, identity: UUID
) -> None:
    source: list[ColumnElement[object] | ColumnElement[str]] = []
    for column in table.c:
        if column.name == "id":
            source.append(func.gen_random_uuid())
        elif column.name in {"dedupe_key", "idempotency_key"}:
            source.append(func.gen_random_uuid().cast(String))
        else:
            source.append(column)
    series = func.generate_series(1, PLAN_ROWS).table_valued("number")
    await connection.execute(
        insert(table).from_select(
            list(table.c.keys()),
            select(*source)
            .select_from(table.join(series, true()))
            .where(table.c.id == identity),
        )
    )
    await connection.execute(text(f"ANALYZE {table.name}"))


def plan_nodes(value: object) -> list[dict[str, object]]:
    result: list[dict[str, object]] = []
    if isinstance(value, dict):
        current = cast("dict[str, object]", value)
        result.append(current)
        for child in current.values():
            result.extend(plan_nodes(child))
    elif isinstance(value, list):
        for child in cast("list[object]", value):
            result.extend(plan_nodes(child))
    return result


def test_completed_barriers_do_not_force_full_table_scans_on_idle_cleanup() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        workflow = await publish(harness, actor.id)
        run = await (await harness.container.get(WorkflowExecutions)).invoke(
            actor.id, workflow, "plan", {"name": "Plan"}
        )
        await finish(await harness.container.get(WorkerHost))
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(runs).values(
                    finished_at=func.clock_timestamp() - timedelta(days=91)
                )
            )
            await connection.execute(
                update(jobs).values(
                    finished_at=func.clock_timestamp() - timedelta(days=91)
                )
            )
        cleanup = await harness.container.get(ExecutionHistoryCleanupWorker)
        for _ in range(5):
            if (await cleanup.once()).status == "idle":
                break
        async with harness.database.engine.begin() as connection:
            job_id = (await connection.scalars(select(jobs.c.id).limit(1))).one()
            await clone_barriers(connection, jobs, job_id)
            await clone_barriers(connection, runs, run.id)
        statements: list[str] = []

        def capture(
            connection: Connection,
            _cursor: DBAPICursor,
            statement: str,
            _parameters: object,
            context: ExecutionContext,
            _many: bool,  # noqa: FBT001 - SQLAlchemy callback.
        ) -> None:
            if (
                statement.startswith("SELECT ")
                and "FOR UPDATE" in statement
                and context.compiled is not None
                and context.compiled.statement is not None
            ):
                statements.append(
                    str(
                        context.compiled.statement.compile(
                            dialect=connection.dialect,
                            compile_kwargs={"literal_binds": True},
                        )
                    )
                )

        engine = harness.database.engine.sync_engine
        event.listen(engine, "before_cursor_execute", capture)
        try:
            assert (await cleanup.once()).status == "idle"
        finally:
            event.remove(engine, "before_cursor_execute", capture)
        evidence: list[object] = []
        async with harness.database.engine.connect() as connection:
            evidence = [
                await connection.scalar(
                    text("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + statement)
                )
                for statement in statements
            ]
        nodes = plan_nodes(evidence)
        assert nodes
        executed_scans = [
            node
            for node in nodes
            if node.get("Node Type") == "Seq Scan"
            and node.get("Relation Name") in {jobs.name, runs.name}
            and float(str(node.get("Actual Loops", 0))) > 0
        ]
        assert not executed_scans
        indexes = {node.get("Index Name") for node in nodes}
        assert "mp_job_history_expiry" in indexes
        assert "mp_job_history_retired" in indexes
        assert "mp_workflow_run_expiry" in indexes
        assert "mp_workflow_run_retired" in indexes
        destination = (
            Path(__file__).parents[3] / ".runtime" / "retention-plans-20261017.json"
        )
        destination.write_text(
            json.dumps({"barriersPerOwner": PLAN_ROWS, "plans": evidence}, indent=2),
            encoding="utf-8",
        )

    run_identity_scenario(scenario, timeout=90)
