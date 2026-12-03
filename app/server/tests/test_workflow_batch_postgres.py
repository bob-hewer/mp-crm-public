"""Operation-local subscriptions and atomic bounded enqueue fanout."""

from __future__ import annotations

import asyncio
import json
from dataclasses import replace
from typing import TYPE_CHECKING
from unittest.mock import patch
from uuid import uuid4

import pytest
from sqlalchemy import event, func, select

from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.changes import Change, ChangeBuffer
from mp_crm.core.execution.context import actor_context
from mp_crm.core.execution.errors import ExecutionConflictError
from mp_crm.core.execution.i_event_deliveries import IEventDeliveries
from mp_crm.core.execution.subscriptions import SubscriptionRegistry
from mp_crm.core.workflows.definition import Definition
from mp_crm.orm.execution.enqueue import enqueue_jobs
from mp_crm.orm.execution.journal import persist_changes
from mp_crm.orm.execution.tables import jobs
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from tests.execution_support import (
    OBJECT,
    ExpectedRollbackError,
    context,
    request,
    setup,
)
from tests.test_identity_postgres import run_identity_scenario
from tests.test_workflow_subscription_selector_postgres import (
    published_definition,
    seed_published,
)

if TYPE_CHECKING:
    from sqlalchemy.engine import Connection, ExecutionContext

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
CHANGE_COUNT = 100


@pytest.mark.parametrize("workflow_count", [0, 1, 10])
def test_one_selection_and_parse_per_flush(workflow_count: int) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        if workflow_count:
            await seed_published(
                harness, [published_definition(OBJECT)] * workflow_count
            )
        resolver = await harness.container.get(IEventDeliveries)
        uow = await harness.container.get(IUnitOfWork)
        entries: tuple[tuple[Change, dict[str, object]], ...] = tuple(
            (
                Change("record.update", OBJECT, uuid4(), "{}", context(uuid4())),
                {"eventId": str(uuid4())},
            )
            for _ in range(CHANGE_COUNT)
        )
        statements: list[str] = []

        def observe(
            _connection: Connection,
            _cursor: object,
            statement: str,
            _parameters: object,
            _context: ExecutionContext,
            _many: bool,  # noqa: FBT001 - SQLAlchemy callback
        ) -> None:
            statements.append(statement)

        engine = harness.database.engine.sync_engine
        event.listen(engine, "before_cursor_execute", observe)
        try:
            with patch.object(
                Definition, "model_validate_json", wraps=Definition.model_validate_json
            ) as parse:
                result = await uow.execute(
                    lambda: resolver.resolve_many(entries), read=True
                )
                assert parse.call_count <= min(workflow_count, 1)
                assert sum("mp_workflow_version" in sql for sql in statements) == 1
                statements.clear()
                parse.reset_mock()
                warm = await uow.execute(
                    lambda: resolver.resolve_many(entries), read=True
                )
                assert warm == result
                assert parse.call_count == 0
        finally:
            event.remove(engine, "before_cursor_execute", observe)
        assert len(result) == CHANGE_COUNT
        assert all(len(deliveries) == workflow_count for deliveries in result)
        assert sum("mp_workflow_version" in sql for sql in statements) == 1
        if workflow_count:
            assert (
                len({row[0].request.idempotency_key for row in result}) == CHANGE_COUNT
            )

    run_identity_scenario(scenario)


def test_bulk_enqueue_replay_conflict_and_rollback() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, row = await setup(harness)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        requests = tuple(request(admin, row, key=str(i)) for i in range(CHANGE_COUNT))
        initial = await raw.execute(lambda: enqueue_jobs(raw.session, requests))
        assert len(initial) == CHANGE_COUNT
        assert all(item.created for item in initial)
        replay = await raw.execute(lambda: enqueue_jobs(raw.session, requests))
        assert not any(item.created for item in replay)
        assert [item.job.id for item in replay] == [item.job.id for item in initial]
        duplicate = request(admin, row, key="duplicate")
        first, second = await raw.execute(
            lambda: enqueue_jobs(raw.session, (duplicate, duplicate))
        )
        assert first.created
        assert not second.created
        assert first.job.id == second.job.id
        fresh = request(admin, row, key="must-rollback")
        conflict = replace(requests[0], max_attempts=requests[0].max_attempts + 1)
        with pytest.raises(ExecutionConflictError):
            await raw.execute(lambda: enqueue_jobs(raw.session, (fresh, conflict)))

        async def rollback() -> None:
            await enqueue_jobs(raw.session, (fresh,))
            raise ExpectedRollbackError

        with pytest.raises(ExpectedRollbackError):
            await raw.execute(rollback)
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(func.count())
                    .select_from(jobs)
                    .where(jobs.c.dedupe_key.like("%must-rollback"))
                )
                == 0
            )
        with pytest.raises(ExecutionConflictError):
            await raw.execute(
                lambda: enqueue_jobs(
                    raw.session, (fresh, replace(fresh, payload={"different": True}))
                )
            )

    run_identity_scenario(scenario)


@pytest.mark.parametrize("workflow_count", [0, 1, 10])
def test_journal_fanout_uses_one_job_insert(workflow_count: int) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, row = await setup(harness)
        if workflow_count:
            await seed_published(
                harness, [published_definition(OBJECT)] * workflow_count
            )
        resolver = await harness.container.get(IEventDeliveries)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        buffer = ChangeBuffer()
        with actor_context(admin.id):
            for _ in range(CHANGE_COUNT):
                buffer.action(
                    "record.update", OBJECT, row.id, {"changedFields": ["name"]}
                )
        statements: list[str] = []

        def observe(
            _connection: Connection,
            _cursor: object,
            statement: str,
            _parameters: object,
            _context: ExecutionContext,
            _many: bool,  # noqa: FBT001 - SQLAlchemy callback
        ) -> None:
            statements.append(statement)

        engine = harness.database.engine.sync_engine
        event.listen(engine, "before_cursor_execute", observe)
        try:
            await raw.execute(
                lambda: persist_changes(
                    raw.session, buffer, SubscriptionRegistry(), resolver
                )
            )
        finally:
            event.remove(engine, "before_cursor_execute", observe)
        assert sum("mp_workflow_version" in sql for sql in statements) == 1
        inserts = [
            sql for sql in statements if sql.startswith(f"INSERT INTO {jobs.name} ")
        ]
        assert len(inserts) == (1 if workflow_count else 0)
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(func.count())
                    .select_from(jobs)
                    .where(jobs.c.handler == "workflow.event")
                )
                == CHANGE_COUNT * workflow_count
            )

    run_identity_scenario(scenario)


def test_batch_conditions_remain_per_change() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        definition = published_definition(OBJECT)
        definition = definition.model_copy(
            update={
                "trigger": definition.trigger.model_copy(
                    update={"config": {"event": {"fields": ["name"]}}}
                )
            }
        )
        await seed_published(harness, [definition])
        resolver = await harness.container.get(IEventDeliveries)
        uow = await harness.container.get(IUnitOfWork)
        entries: tuple[tuple[Change, dict[str, object]], ...] = tuple(
            (
                Change(
                    "record.update",
                    OBJECT,
                    uuid4(),
                    json.dumps(
                        {"changedFields": ["name" if index % 2 == 0 else "other"]}
                    ),
                    context(uuid4()),
                ),
                {"eventId": str(uuid4())},
            )
            for index in range(CHANGE_COUNT)
        )
        result = await uow.execute(lambda: resolver.resolve_many(entries), read=True)
        assert [len(row) for row in result] == [
            1 if index % 2 == 0 else 0 for index in range(CHANGE_COUNT)
        ]

    run_identity_scenario(scenario)


def test_overlapping_batches_converge_without_deadlock() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, row = await setup(harness)
        requests = tuple(request(admin, row, key=str(i)) for i in range(CHANGE_COUNT))

        async def enqueue(*, reverse: bool) -> tuple[object, ...]:
            raw = SqlAlchemyUnitOfWork(harness.database.session_factory)
            result = await raw.execute(
                lambda: enqueue_jobs(
                    raw.session, requests[::-1] if reverse else requests
                )
            )
            return tuple(item.job.id for item in result)

        async with asyncio.timeout(10):
            forward, backward = await asyncio.gather(
                enqueue(reverse=False), enqueue(reverse=True)
            )
        assert forward == backward[::-1]
        assert len(set(forward)) == CHANGE_COUNT

    run_identity_scenario(scenario)
