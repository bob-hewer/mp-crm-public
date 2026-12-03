"""Additive active-record ordering index on fresh and existing PostgreSQL."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from typing import TYPE_CHECKING

import pytest
from sqlalchemy import event, select, text, update

from mp_crm.orm.presentation.tables import layouts, marker
from mp_crm.records.errors import RecordError
from mp_crm.records.reader import RecordReader
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.storage import (
    active_identity_order_index,
    identity_table,
    objects_table,
)
from mp_crm.records.writer import RecordWriter
from tests.test_calculations_metadata import scalar_document
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_deployment_postgres import migrator
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from sqlalchemy.engine import Connection, ExecutionContext

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
INDEX_NAME = str(active_identity_order_index.name)


async def index_oid(harness: IdentityHarness) -> int | None:
    async with harness.database.engine.connect() as connection:
        value: object = await connection.scalar(
            text("SELECT to_regclass(:name)::oid::bigint"), {"name": INDEX_NAME}
        )
    assert value is None or isinstance(value, int)
    return value


async def identity_rows(harness: IdentityHarness) -> list[dict[str, object]]:
    async with harness.database.engine.connect() as connection:
        result = await connection.execute(
            select(identity_table).order_by(identity_table.c.id)
        )
        return [dict(row) for row in result.mappings()]


async def remove_index(harness: IdentityHarness) -> None:
    async with harness.database.engine.begin() as connection:
        await connection.run_sync(active_identity_order_index.drop)
    assert await index_oid(harness) is None


def test_fresh_install_has_one_partial_native_ordering_index() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        assert await index_oid(harness) is not None
        async with harness.database.engine.connect() as connection:
            result = await connection.execute(
                text(
                    "SELECT indexdef FROM pg_indexes "
                    "WHERE schemaname = current_schema() "
                    "AND tablename = 'record_identity' AND indexname = :name"
                ),
                {"name": INDEX_NAME},
            )
            value: object = result.scalar_one()
        assert isinstance(value, str)
        assert "USING btree (object_id, created_at, id)" in value
        assert "WHERE (deleted_at IS NULL)" in value
        assert "UNIQUE" not in value

    run_identity_scenario(scenario)


def test_existing_install_upgrade_preserves_records_and_is_idempotent() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await apply_test_definitions(harness, [scalar_document()])
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        applier = await harness.container.get(SchemaApplier)
        records = [
            await writer.create("CalcScalar", {"name": name})
            for name in ("First", "Second", "Archived")
        ]
        archived = records[-1]
        await writer.archive(archived.object_key, archived.id, archived.version)
        # Exercise the UUID tie-breaker, including archived historical rows.
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(identity_table)
                .where(identity_table.c.id.in_([record.id for record in records]))
                .values(created_at=datetime(2026, 1, 1, tzinfo=UTC))
            )
        before = await identity_rows(harness)
        expected_ids = sorted(record.id for record in records[:-1])
        await remove_index(harness)
        assert await applier.upgrade_system_fields() == []
        installed = await index_oid(harness)
        assert installed is not None
        assert await applier.upgrade_system_fields() == []
        assert await index_oid(harness) == installed
        assert await identity_rows(harness) == before
        rows = await reader.list("CalcScalar", 50, 0)
        assert [row.id for row in rows] == expected_ids
        assert [
            row.id for row in await reader.list("CalcScalar", 50, 1)
        ] == expected_ids[1:]
        assert await reader.count("CalcScalar") == len(expected_ids)

    run_identity_scenario(scenario)


def test_index_upgrade_is_transactional_and_holds_the_ordinary_ddl_lock() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        applier = await harness.container.get(SchemaApplier)
        await remove_index(harness)
        before = await identity_rows(harness)
        async with (
            harness.database.engine.connect() as connection,
            connection.begin() as transaction,
        ):
            await applier.install_system(connection)
            installed: object = await connection.scalar(
                text("SELECT to_regclass(:name)::oid::bigint"), {"name": INDEX_NAME}
            )
            assert isinstance(installed, int)
            locks = await connection.scalars(
                text(
                    "SELECT mode FROM pg_locks WHERE pid = pg_backend_pid() "
                    "AND relation = 'record_identity'::regclass"
                )
            )
            assert "ShareLock" in set(locks)
            await transaction.rollback()
        assert await index_oid(harness) is None
        assert await identity_rows(harness) == before
        assert await applier.upgrade_system_fields() == []
        assert await index_oid(harness) is not None

    run_identity_scenario(scenario)


def test_concurrent_schema_publishers_create_the_missing_index_once() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        applier = await harness.container.get(SchemaApplier)
        await remove_index(harness)
        before = await identity_rows(harness)
        creates: list[str] = []

        def observe(
            _connection: Connection,
            _cursor: object,
            statement: str,
            _parameters: object,
            _context: ExecutionContext,
            _many: bool,  # noqa: FBT001 - SQLAlchemy callback signature
        ) -> None:
            if statement.startswith("CREATE INDEX " + INDEX_NAME):
                creates.append(statement)

        engine = harness.database.engine.sync_engine
        event.listen(engine, "before_cursor_execute", observe)
        try:
            results = await asyncio.gather(
                applier.upgrade_system_fields(), applier.upgrade_system_fields()
            )
        finally:
            event.remove(engine, "before_cursor_execute", observe)
        assert results == [[], []]
        assert len(creates) == 1
        assert await index_oid(harness) is not None
        assert await identity_rows(harness) == before

    run_identity_scenario(scenario)


def test_release_upgrade_installs_index_without_republishing_owner_metadata() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await apply_test_definitions(harness, [scalar_document()])
        writer = await harness.container.get(RecordWriter)
        row = await writer.create("CalcScalar", {"name": "Release survivor"})
        before = await identity_rows(harness)
        async with harness.database.engine.connect() as connection:
            metadata_before = (await connection.execute(select(objects_table))).all()
            layouts_before = (await connection.execute(select(layouts))).all()
        await remove_index(harness)
        schema = await migrator(harness)
        assert await schema.migrate("1.0.1") is True
        installed = await index_oid(harness)
        assert installed is not None
        assert await schema.migrate("1.0.1") is False
        assert await index_oid(harness) == installed
        assert await identity_rows(harness) == before
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.execute(select(objects_table))
            ).all() == metadata_before
            assert (await connection.execute(select(layouts))).all() == layouts_before
        reader = await harness.container.get(RecordReader)
        assert await reader.get(row.object_key, row.id) == row

    run_identity_scenario(scenario)


def test_later_release_owner_failure_rolls_back_ordering_index_creation() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await remove_index(harness)
        before = await identity_rows(harness)
        async with harness.database.engine.begin() as connection:
            await connection.execute(update(marker).values(revision=999))
        creates: list[str] = []

        def observe(
            _connection: Connection,
            _cursor: object,
            statement: str,
            _parameters: object,
            _context: ExecutionContext,
            _many: bool,  # noqa: FBT001 - SQLAlchemy callback signature
        ) -> None:
            if statement.startswith("CREATE INDEX " + INDEX_NAME):
                creates.append(statement)

        engine = harness.database.engine.sync_engine
        event.listen(engine, "before_cursor_execute", observe)
        try:
            with pytest.raises(RecordError):
                await (await migrator(harness)).migrate("1.0.1")
        finally:
            event.remove(engine, "before_cursor_execute", observe)
        assert len(creates) == 1
        assert await index_oid(harness) is None
        assert await identity_rows(harness) == before
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    text("SELECT to_regclass('mp_deployment_release')")
                )
                is None
            )

    run_identity_scenario(scenario)
