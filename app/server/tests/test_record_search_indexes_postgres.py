"""Actual metadata publication, permissions, rollback and Redis-free search plans."""

from __future__ import annotations

import asyncio
import json
import os
from contextlib import contextmanager
from copy import deepcopy
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest
from sqlalchemy import event, select, text, update
from sqlalchemy.exc import ProgrammingError

from mp_crm.core.config import Settings
from mp_crm.orm.database import Database
from mp_crm.orm.presentation.tables import marker
from mp_crm.orm.record_schema_ddl import ensure_trigram_extension
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError, RecordError
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.storage import objects_table, record_table
from mp_crm.records.writer import RecordWriter
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import run_identity_scenario
from tests.test_record_query_scaling_postgres import (
    QueryProbe,
    cases,
    definitions,
    explain,
    measure,
    seed,
)
from tests.test_record_search_indexes import document

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Generator

    from sqlalchemy.engine import Connection, ExecutionContext

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
TEXT_INDEX_FIELDS = 3


async def extension(database: Database) -> tuple[int, str] | None:
    async with database.engine.connect() as connection:
        row = (
            await connection.execute(
                text(
                    "SELECT e.oid::bigint, n.nspname FROM pg_extension e "
                    "JOIN pg_namespace n ON n.oid=e.extnamespace "
                    "WHERE e.extname='pg_trgm'"
                )
            )
        ).one_or_none()
    return None if row is None else (int(row[0]), str(row[1]))


def run_search_scenario(scenario: Callable[[IdentityHarness], Awaitable[None]]) -> None:
    raw = os.environ.get("MP_CRM_TEST_DATABASE_URL")
    if raw is None:
        pytest.skip("MP_CRM_TEST_DATABASE_URL must name the disposable PostgreSQL")
    settings = Settings.model_validate({"env": "test", "database_url": raw})

    async def before() -> tuple[int, str] | None:
        owner = Database(settings)
        try:
            return await extension(owner)
        finally:
            await owner.close()

    previous = asyncio.run(before())
    try:
        run_identity_scenario(scenario)
    finally:

        async def cleanup() -> None:
            owner = Database(settings)
            try:
                current = await extension(owner)
                if previous is None and current is not None:
                    # Harness already dropped only its owned schema. RESTRICT is
                    # deliberate: never cascade through another test's objects.
                    async with owner.engine.begin() as connection:
                        await connection.execute(
                            text("DROP EXTENSION pg_trgm RESTRICT")
                        )
                elif previous is not None:
                    assert current == previous, "Do not alter a shared extension"
            finally:
                await owner.close()

        asyncio.run(cleanup())


@contextmanager
def statements(harness: IdentityHarness) -> Generator[list[str]]:
    captured: list[str] = []

    def observe(
        _connection: Connection,
        _cursor: object,
        statement: str,
        _parameters: object,
        _context: ExecutionContext,
        _many: bool,  # noqa: FBT001 - SQLAlchemy callback
    ) -> None:
        captured.append(statement)

    engine = harness.database.engine.sync_engine
    event.listen(engine, "before_cursor_execute", observe)
    try:
        yield captured
    finally:
        event.remove(engine, "before_cursor_execute", observe)


async def native_index(harness: IdentityHarness) -> tuple[int, str, str]:
    async with harness.database.engine.connect() as connection:
        row = (
            await connection.execute(
                text(
                    "SELECT c.oid::bigint, am.amname, pg_get_indexdef(c.oid) "
                    "FROM pg_class c JOIN pg_am am ON am.oid=c.relam "
                    "WHERE c.oid=to_regclass('\"ix_CalcScalar_search\"')"
                )
            )
        ).one()
    return int(row[0]), str(row[1]), str(row[2])


def test_old_metadata_publication_and_reads_do_not_install_trigram() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        previous = await extension(harness.database)
        raw = document("btree")
        with statements(harness) as observed:
            await apply_test_definitions(harness, [raw])
            oid, method, _ = await native_index(harness)
            await apply_test_definitions(harness, [raw])
            assert (await native_index(harness))[0] == oid
            writer = await harness.container.get(RecordWriter)
            row = await writer.create("CalcScalar", {"name": "Old contract"})
            reader = await harness.container.get(RecordReader)
            assert await reader.get("CalcScalar", row.id) == row
            assert len(await reader.list("CalcScalar", 10, 0)) == 1
            assert await reader.count("CalcScalar") == 1
        assert method == "btree"
        assert await extension(harness.database) == previous
        assert not any("pg_trgm" in sql for sql in observed)

    run_search_scenario(scenario)


def test_gin_publication_preview_reuse_and_search_path_are_correct() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        raw = document()
        applier = await harness.container.get(SchemaApplier)
        previous = await extension(harness.database)
        async with harness.database.engine.begin() as connection:
            with statements(harness) as observed:
                preview = await applier.preview_definitions(
                    connection, [parse_definition(raw)]
                )
            assert preview["applied"] is False
            assert not any(sql.startswith("CREATE ") for sql in observed)
        assert await extension(harness.database) == previous
        await apply_test_definitions(harness, [raw])
        installed = await extension(harness.database)
        assert installed is not None
        assert installed[1] == "public"
        oid, method, ddl = await native_index(harness)
        assert method == "gin"
        assert ddl.count("public.gin_trgm_ops") == TEXT_INDEX_FIELDS
        async with harness.database.engine.connect() as connection:
            assert "public" not in str(
                await connection.scalar(text("SHOW search_path"))
            )
            snapshot = await connection.scalar(
                select(objects_table.c.snapshot).where(
                    objects_table.c.key == "CalcScalar"
                )
            )
            assert isinstance(snapshot, str)
            assert json.loads(snapshot)["indexes"] == raw["indexes"]
        with statements(harness) as observed:
            await apply_test_definitions(harness, [deepcopy(raw)])
        assert await extension(harness.database) == installed
        assert (await native_index(harness))[0] == oid
        assert not any(sql.startswith("CREATE EXTENSION") for sql in observed)

    run_search_scenario(scenario)


def test_changing_method_uses_existing_remove_add_and_preserves_data() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        raw = document("btree")
        await apply_test_definitions(harness, [raw])
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(
            "CalcScalar", {"name": "Привет Special_target", "notes": "Unicode text"}
        )
        old, _, _ = await native_index(harness)
        await apply_test_definitions(harness, [document()])
        new, method, _ = await native_index(harness)
        assert old != new
        assert method == "gin"
        reader = await harness.container.get(RecordReader)
        assert await reader.get("CalcScalar", row.id) == row
        rows = await reader.list(
            "CalcScalar", 10, 0, search="пРИВЕТ", search_fields=("name", "notes")
        )
        assert [item.id for item in rows] == [row.id]
        await apply_test_definitions(harness, [raw])
        restored, method, _ = await native_index(harness)
        assert restored != new
        assert method == "btree"
        assert await reader.get("CalcScalar", row.id) == row

    run_search_scenario(scenario)


def test_preflight_rejects_wrong_access_method_without_repairing_or_publishing() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        raw = document()
        await apply_test_definitions(harness, [raw])
        async with harness.database.engine.begin() as connection:
            await connection.execute(text('DROP INDEX "ix_CalcScalar_search"'))
            await connection.execute(
                text(
                    'CREATE INDEX "ix_CalcScalar_search" ON "record_CalcScalar" '
                    "(name, notes, website)"
                )
            )
        before = await native_index(harness)
        applier = await harness.container.get(SchemaApplier)
        with statements(harness) as observed:
            with pytest.raises(DefinitionError, match="metadata index"):
                async with harness.database.engine.begin() as connection:
                    await applier.preview_definitions(
                        connection, [parse_definition(raw)]
                    )
            with pytest.raises(DefinitionError, match="metadata index"):
                await apply_test_definitions(harness, [raw])
        assert await native_index(harness) == before
        assert not any(
            sql.startswith(("CREATE ", "DROP ", "ALTER ")) for sql in observed
        )

    run_search_scenario(scenario)


def test_gin_publication_later_failure_rolls_back_extension_index_and_snapshot() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        await apply_test_definitions(harness, [document("btree")])
        before = await native_index(harness)
        previous = await extension(harness.database)
        async with harness.database.engine.begin() as connection:
            snapshot = await connection.scalar(
                select(objects_table.c.snapshot).where(
                    objects_table.c.key == "CalcScalar"
                )
            )
            await connection.execute(update(marker).values(revision=999))
        with statements(harness) as observed, pytest.raises(RecordError):
            await apply_test_definitions(harness, [document()])
        assert any(
            sql.startswith("CREATE INDEX") and "USING gin" in sql for sql in observed
        )
        if previous is None:
            assert "CREATE EXTENSION pg_trgm WITH SCHEMA public" in observed
        assert await extension(harness.database) == previous
        assert await native_index(harness) == before
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(objects_table.c.snapshot).where(
                        objects_table.c.key == "CalcScalar"
                    )
                )
                == snapshot
            )

    run_search_scenario(scenario)


def test_preflight_rejects_identically_named_opclass_in_another_namespace() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        raw = document()
        await apply_test_definitions(harness, [raw])
        async with harness.database.engine.begin() as connection:
            # A fixture-owned alias with the SAME name catches namespace-only
            # tampering which SQLAlchemy's unqualified reflection cannot detect.
            await connection.execute(
                text(
                    "CREATE OPERATOR CLASS gin_trgm_ops FOR TYPE text USING gin AS "
                    "OPERATOR 1 public.% (text, text), "
                    "FUNCTION 1 pg_catalog.btint4cmp(integer, integer), "
                    "FUNCTION 2 public.gin_extract_value_trgm(text, internal), "
                    "FUNCTION 3 public.gin_extract_query_trgm(text, internal, "
                    "smallint, "
                    "internal, internal, internal, internal), "
                    "FUNCTION 4 public.gin_trgm_consistent(internal, smallint, text, "
                    "integer, internal, internal, internal, internal), STORAGE integer"
                )
            )
            await connection.execute(text('DROP INDEX "ix_CalcScalar_search"'))
            await connection.execute(
                text(
                    'CREATE INDEX "ix_CalcScalar_search" ON "record_CalcScalar" '
                    "USING gin (name gin_trgm_ops, notes gin_trgm_ops, "
                    "website gin_trgm_ops)"
                )
            )
        before = await native_index(harness)
        assert before[1] == "gin"
        with pytest.raises(DefinitionError, match="metadata index"):
            await apply_test_definitions(harness, [raw])
        assert await native_index(harness) == before

    run_search_scenario(scenario)


def test_extension_in_another_namespace_fails_without_relocation() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        if await extension(harness.database) is not None:
            pytest.skip("Existing shared extension belongs to another owner")
        async with harness.database.engine.begin() as connection:
            await connection.execute(text("CREATE EXTENSION pg_trgm"))
        existing = await extension(harness.database)
        assert existing is not None
        assert existing[1].startswith("identity_test_")
        with (
            statements(harness) as observed,
            pytest.raises(DefinitionError, match="public"),
        ):
            await apply_test_definitions(harness, [document()])
        assert await extension(harness.database) == existing
        assert not any(
            sql.startswith(("ALTER EXTENSION", "DROP EXTENSION")) for sql in observed
        )
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    text("SELECT to_regclass('\"record_CalcScalar\"')")
                )
                is None
            )

    run_search_scenario(scenario)


def test_missing_dependency_permissions_and_unprivileged_public_reuse() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        role = "search_test_" + uuid4().hex
        previous = await extension(harness.database)
        if previous is not None:
            pytest.skip("Absent dependency permission proof requires owned extension")
        async with harness.database.engine.begin() as connection:
            await connection.execute(text("CREATE ROLE " + role + " NOLOGIN"))

        async def restricted_install() -> None:
            async with harness.database.engine.begin() as connection:
                await connection.execute(text("SET LOCAL ROLE " + role))
                await connection.run_sync(ensure_trigram_extension)

        try:
            with pytest.raises(ProgrammingError) as failure:
                await restricted_install()
            assert getattr(failure.value.orig, "sqlstate", None) == "42501"
            assert await extension(harness.database) is None
            async with harness.database.engine.begin() as connection:
                await connection.run_sync(ensure_trigram_extension)
            installed = await extension(harness.database)
            with statements(harness) as observed:
                async with harness.database.engine.begin() as connection:
                    await connection.execute(text("SET LOCAL ROLE " + role))
                    await connection.run_sync(ensure_trigram_extension)
            assert not any(sql.startswith("CREATE EXTENSION") for sql in observed)
            assert await extension(harness.database) == installed
        finally:
            async with harness.database.engine.begin() as connection:
                await connection.execute(text("DROP ROLE " + role))

    run_search_scenario(scenario)


@pytest.mark.parametrize("size", [10_000, 100_000])
def test_metadata_configured_gin_keeps_search_acl_counts_order_and_native_plans(
    size: int,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        definition, relation = await seed(harness, size)
        selected = tuple(
            case
            for case in cases(size, relation)
            if case.name
            in {
                "search_rare",
                "search_common",
                "search_missing",
                "acl_search_rare",
                "acl_denied",
            }
        )
        for case in selected:
            await measure(harness, definition, size, case, "production_btree")
        requested = definitions()
        requested[1]["indexes"] = [
            {"key": "searchName", "fields": ["name"], "method": "gin_trgm"},
            {"key": "searchNotes", "fields": ["notes"], "method": "gin_trgm"},
        ]
        await apply_test_definitions(harness, requested)
        registry = await harness.container.get(Registry)
        async with harness.database.engine.begin() as connection:
            definition = await registry.get(connection, "QueryRecord")
            table = connection.dialect.identifier_preparer.format_table(
                record_table(definition)
            )
            await connection.execute(text("ANALYZE " + table))
        assert all(index.method == "gin_trgm" for index in definition.indexes)
        for case in selected:
            await measure(harness, definition, size, case, "production_metadata_gin")
        # Real planner regression, without forcing enable_seqscan or relying on
        # a timing threshold that would be unstable on a shared CI machine.
        probe = QueryProbe()
        engine = harness.database.engine.sync_engine
        event.listen(engine, "before_cursor_execute", probe.started)
        event.listen(engine, "after_cursor_execute", probe.finished)
        try:
            reader = await harness.container.get(RecordReader)
            await reader.count(
                "QueryRecord", search="special_target", search_fields=("name", "notes")
            )
        finally:
            event.remove(engine, "before_cursor_execute", probe.started)
            event.remove(engine, "after_cursor_execute", probe.finished)
        [sample] = probe.reads
        plan = json.dumps(await explain(harness, sample))
        assert "ix_QueryRecord_searchName" in plan
        assert "ix_QueryRecord_searchNotes" in plan

    run_search_scenario(scenario)
