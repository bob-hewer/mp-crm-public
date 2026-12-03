"""Runtime SQL descriptors follow the existing applied transaction snapshot."""

from __future__ import annotations

import asyncio
from collections import Counter
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest
from sqlalchemy import event, inspect
from sqlalchemy.dialects.postgresql import dialect
from sqlalchemy.engine.default import DefaultExecutionContext
from sqlalchemy.schema import CreateTable

from mp_crm.core.contracts import (
    ConcurrentUnitOfWorkError,
    InactiveUnitOfWorkError,
    NestedOperationFailedError,
)
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError
from mp_crm.records.models import IndexDefinition
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.repository import RecordRepository
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.selection import RecordSelection
from mp_crm.records.storage import record_table
from mp_crm.records.writer import RecordWriter
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from sqlalchemy import Table
    from sqlalchemy.engine import Connection, ExecutionContext

    from mp_crm.records.models import ObjectDefinition, RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
REPEATS = 5


def document() -> dict[str, object]:
    return {
        "formatVersion": 2,
        "key": "TableFixture",
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text", "required": True},
            "quantity": {"type": "integer", "config": {"min": 0}},
        },
    }


@dataclass(frozen=True)
class TableCase:
    registry: Registry
    repository: RecordRepository
    reader: RecordReader
    uow: SqlAlchemyUnitOfWork
    row: RecordResult

    async def definition(self) -> ObjectDefinition:
        return await self.registry.get(self.repository.session, "TableFixture")

    async def table(self) -> Table:
        return await self.registry.table(
            self.repository.session, await self.definition()
        )


async def prepare(harness: IdentityHarness) -> TableCase:
    await apply_test_definitions(harness, [document()])
    writer = await harness.container.get(RecordWriter)
    row = await writer.create("TableFixture", {"name": "Original", "quantity": 1})
    return TableCase(
        await harness.container.get(Registry),
        await harness.container.get(RecordRepository),
        await harness.container.get(RecordReader),
        await harness.container.get(SqlAlchemyUnitOfWork),
        row,
    )


async def publish_extra(harness: IdentityHarness, case: TableCase) -> None:
    changed = document()
    cast("dict[str, object]", changed["fields"])["extra"] = {"type": "short_text"}
    applier = await harness.container.get(SchemaApplier)
    await applier.apply_definitions(
        await case.repository.session.connection(), [parse_definition(changed)]
    )


def test_tables_reuse_within_uow_and_are_distinct_for_other_objects_and_uows() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)

        async def operation() -> Table:
            table = await case.table()
            assert await case.table() is table
            users = await case.registry.get(case.repository.session, "User")
            user_table = await case.registry.table(case.repository.session, users)
            assert user_table is not table
            assert user_table.metadata is not table.metadata
            return table

        first = await case.uow.execute(operation)
        second = await case.uow.execute(operation)
        assert second is not first
        assert second.metadata is not first.metadata

    run_identity_scenario(scenario)


def test_reopening_transaction_on_same_session_rebuilds_tables() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)
        async with harness.database.session_factory() as session:
            async with session.begin():
                definition = await case.registry.get(session, "TableFixture")
                first = await case.registry.table(session, definition)
                assert await case.registry.table(session, definition) is first
            async with session.begin():
                definition = await case.registry.get(session, "TableFixture")
                second = await case.registry.table(session, definition)
                assert second is not first

    run_identity_scenario(scenario)


def test_publication_replaces_tables_in_same_uow_and_keeps_ddl_descriptors_fresh() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)

        async def operation() -> None:
            before = await case.definition()
            original = await case.registry.table(case.repository.session, before)
            fresh = record_table(before)
            assert fresh is not original
            assert fresh.metadata is not original.metadata
            assert str(CreateTable(fresh).compile(dialect=dialect())) == str(
                CreateTable(original).compile(dialect=dialect())
            )
            await publish_extra(harness, case)
            current = await case.definition()
            replacement = await case.registry.table(case.repository.session, current)
            assert current.id == before.id
            assert current.field("name").id == before.field("name").id
            assert replacement is not original
            assert "extra" in replacement.c
            assert "extra" not in original.c
            with pytest.raises(DefinitionError, match="applied domain"):
                await case.registry.table(case.repository.session, before)
            assert await case.table() is replacement

        await case.uow.execute(operation)
        assert "extra" in (await case.uow.execute(case.table)).c

    run_identity_scenario(scenario)


class ExpectedRollbackError(Exception):
    """An intentional outer transaction rollback in the lifecycle scenario."""


def test_rollback_discards_uncommitted_schema_and_descriptors() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)
        originals: list[Table] = []

        async def operation() -> None:
            originals.append(await case.table())
            await publish_extra(harness, case)
            assert "extra" in (await case.table()).c
            raise ExpectedRollbackError

        with pytest.raises(ExpectedRollbackError):
            await case.uow.execute(operation)
        recovered = await case.uow.execute(case.table)
        assert "extra" not in recovered.c
        assert recovered is not originals[0]
        async with harness.database.engine.connect() as connection:
            columns = await connection.run_sync(
                lambda sync: inspect(sync).get_columns(recovered.name)
            )
        assert "extra" not in {column["name"] for column in columns}
        assert (await case.reader.get("TableFixture", case.row.id)).values == {
            "name": "Original",
            "quantity": 1,
        }

    run_identity_scenario(scenario)


def forged(definition: ObjectDefinition, mismatch: str) -> ObjectDefinition:
    if mismatch == "object_id":
        return replace(definition, id=uuid4())
    if mismatch == "object_key":
        return replace(definition, key="UnknownTableFixture")
    if mismatch == "indexes":
        return replace(
            definition, indexes=(IndexDefinition("quantity", ("quantity",)),)
        )
    field = definition.field("quantity")
    changes = {
        "field_id": replace(field, id=uuid4()),
        "field_type": replace(field, type="decimal"),
        "native_type": replace(field, result_type="short_text"),
        "field_config": replace(field, config={"min": 1}),
        "field_key": replace(field, key="changedQuantity"),
    }
    changed = changes[mismatch]
    return replace(
        definition,
        fields=tuple(changed if item is field else item for item in definition.fields),
    )


@pytest.mark.parametrize(
    "mismatch",
    [
        "object_id",
        "object_key",
        "indexes",
        "field_id",
        "field_type",
        "native_type",
        "field_config",
        "field_key",
    ],
)
def test_table_rejects_foreign_applied_ids_and_native_domain(mismatch: str) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)

        async def operation() -> None:
            definition = await case.definition()
            table = await case.registry.table(case.repository.session, definition)
            with pytest.raises(DefinitionError, match="applied domain"):
                await case.registry.table(
                    case.repository.session, forged(definition, mismatch)
                )
            assert await case.table() is table

        await case.uow.execute(operation)

    run_identity_scenario(scenario)


def test_derived_field_applicability_does_not_change_storage_domain() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)

        async def operation() -> None:
            definition = await case.definition()
            table = await case.registry.table(case.repository.session, definition)
            derived = replace(
                definition,
                fields=tuple(
                    replace(
                        field,
                        api_read=False,
                        api_write=False,
                        presentation_detail=False,
                        query_filter=False,
                        editability="read_only",
                    )
                    for field in definition.fields
                ),
            )
            assert await case.registry.table(case.repository.session, derived) is table

        await case.uow.execute(operation)

    run_identity_scenario(scenario)


def test_failed_nested_operation_cannot_use_cached_table_and_next_uow_recovers() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)
        previous: list[Table] = []

        async def failing() -> None:
            raise ExpectedRollbackError

        async def operation() -> None:
            definition = await case.definition()
            previous.append(await case.table())
            with pytest.raises(ExpectedRollbackError):
                await case.uow.execute(failing)
            with pytest.raises(InactiveUnitOfWorkError):
                await case.repository.get(definition, case.row.id)

        with pytest.raises(NestedOperationFailedError):
            await case.uow.execute(operation)
        assert await case.uow.execute(case.table) is not previous[0]
        assert (await case.reader.get("TableFixture", case.row.id)).id == case.row.id

    run_identity_scenario(scenario)


def test_concurrent_task_cannot_read_cached_table() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)

        async def operation() -> None:
            definition = await case.definition()
            original = await case.table()
            with pytest.raises(ConcurrentUnitOfWorkError):
                await asyncio.create_task(case.repository.get(definition, case.row.id))
            assert await case.table() is original
            assert await case.repository.get(definition, case.row.id) is not None

        await case.uow.execute(operation)

    run_identity_scenario(scenario)


@pytest.mark.parametrize("method", ["get", "list", "count", "visible_ids"])
def test_identical_reads_reuse_compiled_query_inside_operation(method: str) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)
        hits: list[str] = []
        table_name = "record_TableFixture"

        def capture(
            _connection: Connection,
            _cursor: object,
            statement: str,
            _parameters: object,
            context: ExecutionContext,
            _many: bool,  # noqa: FBT001 - SQLAlchemy event signature
        ) -> None:
            if statement.startswith("SELECT") and table_name in statement:
                assert isinstance(context, DefaultExecutionContext)
                hits.append(str(context.cache_hit))

        async def operation() -> None:
            for _ in range(REPEATS):
                if method == "get":
                    await case.reader.get("TableFixture", case.row.id)
                elif method == "list":
                    await case.reader.list("TableFixture", 50, 0)
                elif method == "count":
                    await case.reader.count("TableFixture")
                else:
                    await case.reader.visible_ids(
                        "TableFixture", (case.row.id,), RecordSelection()
                    )

        engine = harness.database.engine
        engine.clear_compiled_cache()
        event.listen(engine.sync_engine, "before_cursor_execute", capture)
        try:
            await case.uow.execute(operation)
        finally:
            event.remove(engine.sync_engine, "before_cursor_execute", capture)
        assert Counter(hits) == {
            "CacheStats.CACHE_MISS": 1,
            "CacheStats.CACHE_HIT": REPEATS - 1,
        }

    run_identity_scenario(scenario)
