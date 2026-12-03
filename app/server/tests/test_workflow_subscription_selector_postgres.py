"""Event selection parses only applicable current published definitions."""

from __future__ import annotations

import json
from time import perf_counter
from typing import TYPE_CHECKING
from unittest.mock import patch
from uuid import UUID, uuid4

import pytest
from sqlalchemy import event, insert, select, text, update
from sqlalchemy.schema import DropIndex

from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.changes import Change
from mp_crm.core.execution.i_event_deliveries import IEventDeliveries
from mp_crm.core.workflows.definition import Definition
from mp_crm.orm.workflows.schema import WorkflowSchema
from mp_crm.orm.workflows.tables import (
    published_event_index,
    published_object_key,
    published_trigger_kind,
    published_version_index,
    versions,
    workflows,
)
from mp_crm.records.errors import ValueValidationError
from tests.execution_support import OBJECT, context
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from sqlalchemy.engine import Connection, ExecutionContext

    from mp_crm.core.execution.i_event_deliveries import EventDelivery
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
SELECTOR_INDEX_COUNT = 2


def published_definition(object_key: str, kind: str = "update") -> Definition:
    return Definition.model_validate(
        {
            "name": "Selector",
            "trigger": {"kind": kind, "object_key": object_key},
            "graph": {
                "nodes": [{"id": "start", "kind": "trigger", "label": "Start"}],
                "edges": [],
            },
        }
    )


async def seed_published(
    harness: IdentityHarness, definitions: list[Definition]
) -> list[UUID]:
    flow_rows: list[dict[str, object]] = []
    version_rows: list[dict[str, object]] = []
    for definition in definitions:
        workflow_id, version_id = uuid4(), uuid4()
        flow_rows.append(
            {
                "id": workflow_id,
                "name": definition.name,
                "revision": 2,
                "draft_json": definition.model_dump_json(),
                "published_version_id": version_id,
                "active": definition.trigger.config.get("enabled") is not False,
            }
        )
        version_rows.append(
            {
                "id": version_id,
                "workflow_id": workflow_id,
                "definition_json": definition.model_dump_json(),
                "checksum": definition.checksum(),
            }
        )
    async with harness.database.engine.begin() as connection:
        await connection.execute(insert(workflows), flow_rows)
        await connection.execute(insert(versions), version_rows)
    return [UUID(str(row["id"])) for row in version_rows]


@pytest.mark.parametrize("unrelated_count", [0, 200])
def test_event_selector_does_not_parse_unrelated_publications(
    unrelated_count: int,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        ids = await seed_published(
            harness,
            [published_definition(OBJECT)]
            + [published_definition("OtherObject") for _ in range(unrelated_count)]
            + [published_definition(OBJECT, "read") for _ in range(unrelated_count)],
        )
        resolver = await harness.container.get(IEventDeliveries)
        uow = await harness.container.get(IUnitOfWork)
        change = Change("record.update", OBJECT, uuid4(), "{}", context(uuid4()))

        async def resolve() -> tuple[EventDelivery, ...]:
            return await resolver.resolve(change, {"eventId": str(uuid4())})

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

        started = perf_counter()
        engine = harness.database.engine.sync_engine
        event.listen(engine, "before_cursor_execute", observe)
        try:
            with patch.object(
                Definition, "model_validate_json", wraps=Definition.model_validate_json
            ) as parse:
                deliveries = await uow.execute(resolve, read=True)
                parsed = parse.call_count
        finally:
            event.remove(engine, "before_cursor_execute", observe)
        assert len(deliveries) == 1
        assert deliveries[0].request.payload["versionId"] == str(ids[0])
        print(  # noqa: T201 - comparable DB-08 selector baseline
            json.dumps(
                {
                    "publishedDefinitions": len(ids),
                    "parsedDefinitions": parsed,
                    "sqlStatements": len(statements),
                    "publicationSelects": sum(
                        "mp_workflow_version" in statement for statement in statements
                    ),
                    "elapsedMs": round((perf_counter() - started) * 1000, 2),
                }
            )
        )
        assert parsed <= 1

    run_identity_scenario(scenario)


def test_selector_query_uses_published_event_expression_index() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await seed_published(
            harness,
            [published_definition(OBJECT)]
            + [published_definition("OtherObject") for _ in range(400)],
        )
        statement = (
            select(versions.c.id)
            .join(workflows, workflows.c.published_version_id == versions.c.id)
            .where(
                published_object_key == OBJECT,
                published_trigger_kind.in_(("update", "field_date")),
            )
            .order_by(workflows.c.id)
        )
        async with harness.database.engine.begin() as connection:
            await connection.execute(text("ANALYZE mp_workflow_version"))
            await connection.execute(text("ANALYZE mp_workflow"))
            compiled = str(
                statement.compile(
                    dialect=connection.dialect, compile_kwargs={"literal_binds": True}
                )
            )
            plan = await connection.scalar(text("EXPLAIN (FORMAT JSON) " + compiled))
            assert "mp_workflow_version_event" in json.dumps(plan)

    run_identity_scenario(scenario)


def test_selector_indexes_upgrade_existing_storage_idempotently() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await seed_published(harness, [published_definition(OBJECT)])
        async with harness.database.engine.begin() as connection:
            await connection.execute(DropIndex(published_event_index))
            await connection.execute(DropIndex(published_version_index))
            assert await WorkflowSchema.install(connection) is False
            assert await WorkflowSchema.install(connection) is False
            assert (
                await connection.scalar(
                    text(
                        "SELECT count(*) FROM pg_indexes "
                        "WHERE schemaname = current_schema() "
                        "AND indexname IN ('mp_workflow_version_event', "
                        "'mp_workflow_published_version')"
                    )
                )
                == SELECTOR_INDEX_COUNT
            )
            assert await connection.scalar(select(versions.c.checksum)) == (
                published_definition(OBJECT).checksum()
            )

    run_identity_scenario(scenario)


def test_selector_tracks_publication_pointer_and_checks_selected_checksum() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        definition = published_definition(OBJECT)
        [version_id] = await seed_published(harness, [definition])
        resolver = await harness.container.get(IEventDeliveries)
        uow = await harness.container.get(IUnitOfWork)
        change = Change("record.update", OBJECT, uuid4(), "{}", context(uuid4()))

        async def resolve() -> tuple[EventDelivery, ...]:
            return await resolver.resolve(change, {"eventId": str(uuid4())})

        assert len(await uow.execute(resolve, read=True)) == 1
        async with harness.database.engine.begin() as connection:
            workflow_id = await connection.scalar(
                select(versions.c.workflow_id).where(versions.c.id == version_id)
            )
            assert workflow_id is not None
            await connection.execute(
                update(workflows)
                .where(workflows.c.id == workflow_id)
                .values(published_version_id=None)
            )
        assert await uow.execute(resolve, read=True) == ()
        replacement_id = uuid4()
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                insert(versions).values(
                    id=replacement_id,
                    workflow_id=workflow_id,
                    definition_json=definition.model_dump_json(),
                    checksum="0" * 64,
                )
            )
            # An unpublished version is never selected, including corrupt checksums.
        assert await uow.execute(resolve, read=True) == ()
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(workflows)
                .where(workflows.c.id == workflow_id)
                .values(published_version_id=replacement_id)
            )
        with pytest.raises(ValueValidationError, match="checksum"):
            await uow.execute(resolve, read=True)

    run_identity_scenario(scenario)


def test_disabled_matching_publication_does_not_deliver() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        definition = published_definition(OBJECT)
        disabled = definition.model_copy(
            update={
                "trigger": definition.trigger.model_copy(
                    update={"config": {"enabled": False}}
                )
            }
        )
        [selected_id, _] = await seed_published(harness, [definition, disabled])
        resolver = await harness.container.get(IEventDeliveries)
        uow = await harness.container.get(IUnitOfWork)
        change = Change("record.update", OBJECT, uuid4(), "{}", context(uuid4()))

        async def resolve() -> tuple[EventDelivery, ...]:
            return await resolver.resolve(change, {"eventId": str(uuid4())})

        deliveries = await uow.execute(resolve, read=True)
        assert len(deliveries) == 1
        assert deliveries[0].request.payload["versionId"] == str(selected_id)

    run_identity_scenario(scenario)
