"""F5: real record writes, one flush selection and bounded durable fanout."""

from __future__ import annotations

import json
import sys
from collections import Counter
from functools import partial
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest
from sqlalchemy import event, func, select

from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordCreate, RecordPatch
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.context import actor_context
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.definition import Graph
from mp_crm.orm.execution.tables import audit, events, jobs, receipts
from mp_crm.records.reader import RecordReader
from tests.execution_support import OBJECT, ExpectedRollbackError, setup
from tests.test_identity_postgres import run_identity_scenario
from tests.test_workflow_subscription_selector_postgres import published_definition

if TYPE_CHECKING:
    from types import FrameType

    from sqlalchemy.engine import Connection, ExecutionContext

    from mp_crm.records.models import RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
RECORDS = 100


def assert_batch_sql(
    statements: list[str], subscribers: int
) -> tuple[int, dict[str, int]]:
    matching = sum("FROM mp_workflow_version" in statement for statement in statements)
    inserts = {
        table.name: sum(
            statement.startswith(f"INSERT INTO {table.name}")
            for statement in statements
        )
        for table in (audit, events, jobs, receipts)
    }
    assert matching == 1
    assert inserts == {
        audit.name: 1,
        events.name: 1,
        jobs.name: int(subscribers > 0),
        receipts.name: int(subscribers > 0),
    }
    return matching, inserts


async def prepare_fanout(
    harness: IdentityHarness, subscribers: int
) -> tuple[RecordResult, list[RecordResult], set[str]]:
    actor, first = await setup(harness)
    commands = await harness.container.get(AuthorizedRecordCommands)
    uow = await harness.container.get(IUnitOfWork)
    records: list[RecordResult] = [first]

    async def seed() -> None:
        records.extend(
            [
                await commands.create(
                    actor.id,
                    OBJECT,
                    RecordCreate(first.model_revision, {"name": f"Before {index}"}),
                )
                for index in range(1, RECORDS)
            ]
        )

    await uow.execute(seed)
    administration = await harness.container.get(WorkflowAdministration)
    version_ids: set[str] = set()
    for index in range(subscribers):
        identity = uuid4()
        definition = published_definition(OBJECT).model_dump(mode="json")
        await administration.save(actor.id, identity, 0, f"Fanout {index}", definition)
        version_ids.add(
            str(
                (await administration.publish(actor.id, identity, 1))[
                    "publishedVersionId"
                ]
            )
        )
    return actor, records, version_ids


async def assert_rollback(
    harness: IdentityHarness, records: list[RecordResult]
) -> None:
    reader = await harness.container.get(RecordReader)
    for record in records:
        current = await reader.get(OBJECT, record.id)
        assert current.version == record.version
        assert current.values["name"] == record.values["name"]
    async with harness.database.engine.connect() as connection:
        assert await connection.scalar(select(func.count()).select_from(jobs)) == 0
        assert await connection.scalar(select(func.count()).select_from(receipts)) == 0
        assert (
            await connection.scalar(
                select(func.count())
                .select_from(events)
                .where(
                    events.c.event_type == "record.update",
                    events.c.object_key == OBJECT,
                )
            )
            == 0
        )


async def fanout_scenario(harness: IdentityHarness, subscribers: int) -> None:
    actor, records, version_ids = await prepare_fanout(harness, subscribers)
    commands = await harness.container.get(AuthorizedRecordCommands)
    uow = await harness.container.get(IUnitOfWork)

    async def change() -> None:
        for record in records:
            await commands.update(
                actor.id,
                OBJECT,
                record.id,
                RecordPatch(record.version, record.model_revision, {"name": "After"}),
            )

    engine = harness.database.engine.sync_engine
    failure_table = receipts.name if subscribers else events.name

    def fail_after_flush(
        _connection: Connection,
        _cursor: object,
        statement: str,
        _parameters: object,
        _context: ExecutionContext,
        _many: bool,  # noqa: FBT001 - SQLAlchemy event signature
    ) -> None:
        if statement.startswith(f"INSERT INTO {failure_table}"):
            raise ExpectedRollbackError

    event.listen(engine, "after_cursor_execute", fail_after_flush)
    try:
        with actor_context(actor.id), pytest.raises(ExpectedRollbackError):
            await uow.execute(change)
    finally:
        event.remove(engine, "after_cursor_execute", fail_after_flush)
    await assert_rollback(harness, records)

    statements: list[str] = []
    graph_validations = 0

    def observe(
        _connection: Connection,
        _cursor: object,
        statement: str,
        _parameters: object,
        _context: ExecutionContext,
        _many: bool,  # noqa: FBT001 - SQLAlchemy event signature
    ) -> None:
        statements.append(statement)

    def profile(frame: FrameType, kind: str, _argument: object) -> None:
        nonlocal graph_validations
        if kind == "call" and frame.f_code is Graph.validate_graph.__code__:
            graph_validations += 1

    previous_profile = sys.getprofile()
    event.listen(engine, "before_cursor_execute", observe)
    sys.setprofile(profile)
    try:
        # Positive control: observe the actual Pydantic graph validator,
        # including calls through its compiled schema, before measuring work.
        published_definition(OBJECT)
        assert graph_validations > 0
        graph_validations = 0
        with actor_context(actor.id):
            await uow.execute(change)
    finally:
        sys.setprofile(previous_profile)
        event.remove(engine, "before_cursor_execute", observe)
    matching, inserts = assert_batch_sql(statements, subscribers)
    assert graph_validations == 0  # Prior rolled-back flush warmed immutable versions.
    async with harness.database.engine.connect() as connection:
        queued = (
            (
                await connection.execute(
                    select(jobs.c.payload_json).where(
                        jobs.c.handler == "workflow.event"
                    )
                )
            )
            .scalars()
            .all()
        )
        selected = Counter(str(json.loads(payload)["versionId"]) for payload in queued)
        assert selected == Counter(dict.fromkeys(version_ids, RECORDS))
        assert (
            await connection.scalar(select(func.count()).select_from(receipts))
            == RECORDS * subscribers
        )
        linked = await connection.scalar(
            select(func.count()).select_from(
                receipts.join(events, events.c.id == receipts.c.event_id).join(
                    jobs, jobs.c.id == receipts.c.job_id
                )
            )
        )
        assert linked == RECORDS * subscribers
        assert (
            await connection.scalar(
                select(func.count())
                .select_from(events)
                .where(
                    events.c.event_type == "record.update",
                    events.c.object_key == OBJECT,
                )
            )
            == RECORDS
        )
    print(  # noqa: T201 - explicit F5 counts, no latency claim
        json.dumps(
            {
                "records": RECORDS,
                "workflows": subscribers,
                "redis": False,
                "matchingSelects": matching,
                "graphValidations": graph_validations,
                "sqlStatements": len(statements),
                "inserts": inserts,
                "deliveries": len(queued),
                "rollbackVerified": True,
            }
        )
    )


@pytest.mark.parametrize("subscribers", [0, 1, 10])
def test_one_hundred_real_changes_matching_enqueue_and_rollback(
    subscribers: int,
) -> None:
    run_identity_scenario(
        partial(fanout_scenario, subscribers=subscribers), timeout=120
    )
