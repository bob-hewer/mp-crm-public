"""Comparable journal round trips, ordering, references and atomic rollback."""

from __future__ import annotations

import json
from time import perf_counter
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest
from sqlalchemy import event, func, select
from sqlalchemy.exc import IntegrityError

from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordCreate, RecordPatch
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.changes import MAX_CHANGES, ChangeBuffer
from mp_crm.core.execution.context import actor_context, execution_context
from mp_crm.core.execution.errors import JournalLimitError
from mp_crm.core.execution.i_event_deliveries import EventDelivery
from mp_crm.core.execution.models import HandlerKey, JobRequest
from mp_crm.core.execution.subscriptions import Subscription, SubscriptionRegistry
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.orm.execution.journal import MAX_DELIVERIES, persist_changes
from mp_crm.orm.execution.tables import audit, events, jobs, receipts
from mp_crm.workers.host import WorkerHost
from tests.execution_support import OBJECT, ExpectedRollbackError, context, setup
from tests.test_identity_postgres import run_identity_scenario
from tests.test_workflow_runtime_postgres import finish
from tests.test_workflow_subscription_selector_postgres import published_definition

if TYPE_CHECKING:
    from sqlalchemy.engine import Connection, ExecutionContext

    from mp_crm.core.execution.changes import Change
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
FIXTURE_OBJECT = "JournalFixture"
FIXTURE_EVENT = "journal.fixture"
FAIL_AFTER = 3


def fixture_subscriptions(count: int) -> SubscriptionRegistry:
    return SubscriptionRegistry(
        [
            Subscription(
                f"fixture.{index}", 1, FIXTURE_EVENT, HandlerKey("fixture.consumer", 1)
            )
            for index in range(count)
        ]
    )


def fixture_buffer(count: int) -> ChangeBuffer:
    buffer = ChangeBuffer()
    with execution_context(context(uuid4())):
        for index in range(count):
            buffer.action(FIXTURE_EVENT, FIXTURE_OBJECT, None, {"index": index})
    return buffer


@pytest.mark.parametrize("count", [0, 1, 20])
@pytest.mark.parametrize("subscribers", [0, 2])
def test_journal_batches_inserts_and_preserves_links(
    count: int, subscribers: int
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        statements: list[str] = []

        def observe(
            _connection: Connection,
            _cursor: object,
            statement: str,
            _parameters: object,
            _context: ExecutionContext,
            _many: bool,  # noqa: FBT001 - SQLAlchemy callback signature
        ) -> None:
            statements.append(statement)

        engine = harness.database.engine.sync_engine
        event.listen(engine, "before_cursor_execute", observe)
        started = perf_counter()
        try:
            async with harness.database.engine.begin() as connection:
                await persist_changes(
                    connection,
                    fixture_buffer(count),
                    fixture_subscriptions(subscribers),
                )
        finally:
            elapsed_ms = (perf_counter() - started) * 1000
            event.remove(engine, "before_cursor_execute", observe)
        inserts = {
            table.name: sum(
                statement.startswith(f"INSERT INTO {table.name}")
                for statement in statements
            )
            for table in (audit, events, receipts)
        }
        print(  # noqa: T201 - comparable DB-09 journal baseline
            json.dumps(
                {
                    "changes": count,
                    "subscribers": subscribers,
                    "sqlStatements": len(statements),
                    "inserts": inserts,
                    "elapsedMs": round(elapsed_ms, 2),
                }
            )
        )
        async with harness.database.engine.connect() as connection:
            rows = (
                await connection.execute(
                    select(audit.c.details_json)
                    .where(audit.c.object_key == FIXTURE_OBJECT)
                    .order_by(audit.c.sequence)
                )
            ).scalars()
            assert [json.loads(row)["index"] for row in rows] == list(range(count))
            linked = await connection.scalar(
                select(func.count())
                .select_from(events.join(audit, events.c.audit_id == audit.c.id))
                .where(audit.c.object_key == FIXTURE_OBJECT)
            )
            assert linked == count
            deliveries = (
                (
                    await connection.execute(
                        select(
                            receipts.c.subscription_version,
                            receipts.c.event_id,
                            jobs.c.payload_json,
                            jobs.c.context_json,
                            jobs.c.dedupe_key,
                        )
                        .join(jobs, jobs.c.id == receipts.c.job_id)
                        .join(events, events.c.id == receipts.c.event_id)
                        .where(events.c.object_key == FIXTURE_OBJECT)
                    )
                )
                .mappings()
                .all()
            )
            assert len(deliveries) == count * subscribers
            assert all(row["subscription_version"] == 1 for row in deliveries)
            assert len({row["dedupe_key"] for row in deliveries}) == len(deliveries)
            for row in deliveries:
                assert json.loads(row["payload_json"])["eventId"] == str(
                    row["event_id"]
                )
                assert json.loads(row["context_json"])["causationId"] == str(
                    row["event_id"]
                )
        assert inserts[audit.name] == int(count > 0)
        assert inserts[events.name] == int(count > 0)
        assert inserts[receipts.name] == int(count > 0 and subscribers > 0)

    run_identity_scenario(scenario)


class FailingDeliveries:
    async def resolve_many(
        self, entries: tuple[tuple[Change, dict[str, object]], ...]
    ) -> tuple[tuple[EventDelivery, ...], ...]:
        return tuple(
            [await self.resolve(change, payload) for change, payload in entries]
        )

    def __init__(self) -> None:
        self.calls = 0

    async def resolve(
        self, change: Change, payload: dict[str, object]
    ) -> tuple[EventDelivery, ...]:
        assert change.event_type == FIXTURE_EVENT
        assert "eventId" in payload
        self.calls += 1
        if self.calls == FAIL_AFTER:
            raise ExpectedRollbackError
        return ()


async def assert_fixture_rolled_back(harness: IdentityHarness) -> None:
    async with harness.database.engine.connect() as connection:
        assert (
            await connection.scalar(
                select(func.count())
                .select_from(audit)
                .where(audit.c.object_key == FIXTURE_OBJECT)
            )
            == 0
        )
        assert (
            await connection.scalar(
                select(func.count())
                .select_from(events)
                .where(events.c.object_key == FIXTURE_OBJECT)
            )
            == 0
        )
        assert (
            await connection.scalar(
                select(func.count())
                .select_from(jobs)
                .where(jobs.c.handler == "fixture.consumer")
            )
            == 0
        )
        assert await connection.scalar(select(func.count()).select_from(receipts)) == 0


def test_journal_delivery_failure_rolls_back_all_batch_state() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        resolver = FailingDeliveries()
        with pytest.raises(ExpectedRollbackError):
            async with harness.database.engine.begin() as connection:
                await persist_changes(
                    connection, fixture_buffer(20), fixture_subscriptions(2), resolver
                )
        assert resolver.calls == FAIL_AFTER
        await assert_fixture_rolled_back(harness)

    run_identity_scenario(scenario)


class DuplicateDeliveries:
    async def resolve_many(
        self, entries: tuple[tuple[Change, dict[str, object]], ...]
    ) -> tuple[tuple[EventDelivery, ...], ...]:
        return tuple(
            [await self.resolve(change, payload) for change, payload in entries]
        )

    async def resolve(
        self, change: Change, payload: dict[str, object]
    ) -> tuple[EventDelivery, ...]:
        delivery = EventDelivery(
            "fixture.duplicate",
            JobRequest(
                HandlerKey("fixture.consumer", 1),
                payload,
                change.context,
                idempotency_key=str(payload["eventId"]),
            ),
        )
        return (delivery, delivery)


def test_batch_receipt_constraint_failure_rolls_back_all_state() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        with pytest.raises(IntegrityError):
            async with harness.database.engine.begin() as connection:
                await persist_changes(
                    connection,
                    fixture_buffer(20),
                    fixture_subscriptions(0),
                    DuplicateDeliveries(),
                )
        await assert_fixture_rolled_back(harness)

    run_identity_scenario(scenario)


def test_journal_delivery_limit_rolls_back_all_batch_state() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        with pytest.raises(JournalLimitError):
            async with harness.database.engine.begin() as connection:
                await persist_changes(
                    connection,
                    fixture_buffer(MAX_DELIVERIES // 2 + 1),
                    fixture_subscriptions(2),
                )
        await assert_fixture_rolled_back(harness)

    run_identity_scenario(scenario)


def test_maximum_journal_batch_preserves_all_events() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        async with harness.database.engine.begin() as connection:
            await persist_changes(
                connection, fixture_buffer(MAX_CHANGES), fixture_subscriptions(0)
            )
        async with harness.database.engine.connect() as connection:
            rows = (
                await connection.execute(
                    select(audit.c.details_json)
                    .where(audit.c.object_key == FIXTURE_OBJECT)
                    .order_by(audit.c.sequence)
                )
            ).scalars()
            assert [json.loads(row)["index"] for row in rows] == list(
                range(MAX_CHANGES)
            )
            assert (
                await connection.scalar(
                    select(func.count())
                    .select_from(events)
                    .where(events.c.object_key == FIXTURE_OBJECT)
                )
                == MAX_CHANGES
            )

    run_identity_scenario(scenario)


def test_batch_dynamic_filters_use_snapshots_and_pin_published_version() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, matching = await setup(harness)
        commands = await harness.container.get(AuthorizedRecordCommands)
        other = await commands.create(
            actor.id, OBJECT, RecordCreate(matching.model_revision, {"name": "Other"})
        )
        workflow_id = uuid4()
        workflows = await harness.container.get(WorkflowAdministration)
        definition = published_definition(OBJECT)
        definition = definition.model_copy(
            update={
                "trigger": definition.trigger.model_copy(
                    update={
                        "config": {
                            "event": {
                                "fields": ["name"],
                                "filters": [
                                    {"field": "name", "op": "eq", "value": "Match"}
                                ],
                            }
                        }
                    }
                )
            }
        )
        draft: dict[str, object] = definition.model_dump(mode="json")
        await workflows.save(actor.id, workflow_id, 0, "Filtered batch", draft)
        pinned = await workflows.publish(actor.id, workflow_id, 1)

        async def update_both() -> None:
            for record, name in ((matching, "Match"), (other, "Does not match")):
                await commands.update(
                    actor.id,
                    OBJECT,
                    record.id,
                    RecordPatch(record.version, record.model_revision, {"name": name}),
                )

        with actor_context(actor.id):
            await (await harness.container.get(IUnitOfWork)).execute(update_both)
        await workflows.save(actor.id, workflow_id, 2, "New draft", draft)
        await workflows.publish(actor.id, workflow_id, 3)
        await finish(await harness.container.get(WorkerHost))
        executions = await harness.container.get(WorkflowExecutions)
        runs = await executions.page(actor.id, workflow_id)
        assert len(runs) == 1
        assert runs[0]["status"] == "succeeded"
        assert runs[0]["versionId"] == pinned["publishedVersionId"]

    run_identity_scenario(scenario)
