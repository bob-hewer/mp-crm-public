"""Large byte-bounded journals preserve order across PostgreSQL insert batches."""

from __future__ import annotations

from typing import TYPE_CHECKING, cast
from unittest.mock import patch
from uuid import UUID, uuid4

import pytest
from sqlalchemy import event, func, select
from sqlalchemy.exc import IntegrityError

from mp_crm.core.execution.changes import ChangeBuffer
from mp_crm.core.execution.context import ExecutionContext, execution_context
from mp_crm.core.execution.json_codec import json_object
from mp_crm.core.execution.subscriptions import SubscriptionRegistry
from mp_crm.orm.execution.journal import persist_changes
from mp_crm.orm.execution.tables import audit, events
from mp_crm.relations.models import RecordReference
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from sqlalchemy.engine import Connection
    from sqlalchemy.engine import ExecutionContext as SqlExecutionContext

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
EDGE_COUNT = 10_000
PG_MAX_BIND_PARAMETERS = 65_535


def relation_fixture(count: int) -> tuple[ChangeBuffer, RecordReference, list[UUID]]:
    buffer = ChangeBuffer()
    targets = [UUID(int=index + 1) for index in range(count)]
    source = RecordReference("JournalEdgeFixture", uuid4())
    relation = uuid4()
    context = ExecutionContext(None, None, uuid4(), origin="maintenance")
    with execution_context(context):
        for target in targets:
            buffer.relation(
                relation, source, RecordReference("Target", target), added=False
            )
    return buffer, source, targets


def test_byte_bounded_relation_journal_exceeds_one_sql_bind_batch_safely() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        buffer, source, targets = relation_fixture(EDGE_COUNT)
        bind_counts: dict[str, list[int]] = {audit.name: [], events.name: []}

        def observe(
            _connection: Connection,
            _cursor: object,
            statement: str,
            parameters: object,
            _context: SqlExecutionContext,
            _many: bool,  # noqa: FBT001 - SQLAlchemy event signature
        ) -> None:
            for name, counts in bind_counts.items():
                if statement.startswith(f"INSERT INTO {name} "):
                    assert isinstance(parameters, dict)
                    counts.append(len(cast("dict[str, object]", parameters)))

        engine = harness.database.engine.sync_engine
        event.listen(engine, "before_cursor_execute", observe)
        try:
            async with harness.database.engine.begin() as connection:
                await persist_changes(connection, buffer, SubscriptionRegistry(()))
        finally:
            event.remove(engine, "before_cursor_execute", observe)
        assert sum(bind_counts[events.name]) > PG_MAX_BIND_PARAMETERS
        assert all(len(counts) > 1 for counts in bind_counts.values())
        assert all(
            count < PG_MAX_BIND_PARAMETERS
            for counts in bind_counts.values()
            for count in counts
        )
        async with harness.database.engine.connect() as connection:
            rows = (
                await connection.execute(
                    select(audit.c.details_json, events.c.payload_json)
                    .select_from(audit.join(events, events.c.audit_id == audit.c.id))
                    .where(audit.c.object_key == source.object_key)
                    .order_by(audit.c.sequence)
                )
            ).all()
        assert len(rows) == EDGE_COUNT
        assert [json_object(row.details_json)["targetId"] for row in rows] == [
            str(target) for target in targets
        ]
        assert all(
            json_object(row.payload_json)["type"] == "relation.unlink" for row in rows
        )
        assert [json_object(row.payload_json)["targetId"] for row in rows] == [
            str(target) for target in targets
        ]

    run_identity_scenario(scenario, timeout=120)


def test_late_insert_batch_failure_rolls_back_all_preceding_journal_batches() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        count = 1200
        buffer, source, _ = relation_fixture(count)
        identities = [uuid4() for _ in range(count * 2)]
        identities[-2] = identities[0]
        with (
            patch("mp_crm.orm.execution.journal.uuid4", side_effect=identities),
            pytest.raises(IntegrityError),
        ):
            async with harness.database.engine.begin() as connection:
                await persist_changes(connection, buffer, SubscriptionRegistry(()))
        async with harness.database.engine.connect() as connection:
            for table in (audit, events):
                assert (
                    await connection.scalar(
                        select(func.count())
                        .select_from(table)
                        .where(table.c.object_key == source.object_key)
                    )
                    == 0
                )

    run_identity_scenario(scenario, timeout=60)
