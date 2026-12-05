"""Bounded incoming drains, unknown totals and schema drift rejection."""

from __future__ import annotations

import json
import re
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest
from sqlalchemy import Index, event, inspect, literal, select, text

from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.core.execution.errors import ExecutionSchemaError
from mp_crm.core.execution.i_job_repository import IJobRepository
from mp_crm.core.identity.errors import IdentitySchemaError
from mp_crm.core.identity.virtual_identities import VirtualIdentities
from mp_crm.orm.deployment import storage_contract
from mp_crm.orm.relations.tables import relation_table
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.selection import RowVisibility, TargetMatch
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.graph import RelationGraph
from mp_crm.workers.host import LEASE, WorkerHost
from mp_crm.workers.record_trash_cleanup import RecordTrashCleanupWorker
from mp_crm.workers.record_trash_purge import TRASH_PURGE_HANDLER
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_deployment_postgres import migrator
from tests.test_identity_postgres import run_identity_scenario
from tests.test_record_trash_postgres import OLD_ARCHIVE_DATE, set_trash_date
from tests.test_relation_collection_scaling_postgres import ANCHOR, FIELDS, TARGET, seed

if TYPE_CHECKING:
    from sqlalchemy.engine import Connection, ExecutionContext
    from sqlalchemy.engine.interfaces import DBAPICursor, ReflectedIndex

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
INCOMING = 10_000
BATCH = 100
VERSION = "1.5.1"
SOURCE = "RetentionSource"


def read_indexes(connection: Connection, name: str) -> list[ReflectedIndex]:
    return inspect(connection).get_indexes(name)


def relation_documents() -> list[dict[str, object]]:
    return [
        {
            "formatVersion": 2,
            "key": SOURCE,
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text"},
                "tags": {"type": "relation_many"},
                "parent": {"type": "relation"},
            },
            "relations": {
                "tags": {
                    "kind": "many_to_many",
                    "sourceField": "tags",
                    "target": "RetentionTarget",
                },
                "parent": {
                    "kind": "polymorphic_to_one",
                    "sourceField": "parent",
                    "allowedTargets": ["RetentionTarget"],
                },
            },
        },
        {
            "formatVersion": 2,
            "key": "RetentionTarget",
            "titleField": "name",
            "fields": {"name": {"type": "short_text"}},
        },
    ]


def test_incoming_drain_uses_bounded_index_and_does_not_recount_collection() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await (await harness.container.get(VirtualIdentities)).ensure_system()
        fixture = await seed(harness, INCOMING, 1, 1, owner=admin.id)
        record_id = fixture.targets[0]
        registry = await harness.container.get(Registry)
        async with harness.database.engine.begin() as connection:
            graph = RelationGraph(await registry.all(connection))
            relation = graph.get(ANCHOR, FIELDS[0])
            table = relation_table(relation)
            await connection.execute(text("ANALYZE " + table.name))
            query = (
                select(*table.primary_key.columns)
                .where(table.c.target_id == record_id)
                .order_by(*table.primary_key.columns)
                .limit(BATCH)
            )
            sql = str(
                query.compile(
                    dialect=connection.dialect, compile_kwargs={"literal_binds": True}
                )
            )
            plan = await connection.scalar(
                text("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + sql)
            )
            encoded = json.dumps(plan)
            assert f"ix_{relation.id.hex}_reverse" in encoded
            assert '"Node Type": "Sort"' not in encoded
            assert '"Actual Rows": 100' in encoded
        await (await harness.container.get(RecordWriter)).delete(TARGET, record_id, 1)
        await set_trash_date(harness, record_id, OLD_ARCHIVE_DATE)
        await (await harness.container.get(RecordTrashCleanupWorker)).once()
        repository = await harness.container.get(IJobRepository)
        uow = await harness.container.get(IUnitOfWork)
        statements: list[str] = []

        def capture(
            _connection: Connection,
            _cursor: DBAPICursor,
            statement: str,
            _parameters: object,
            _context: ExecutionContext,
            _executemany: object,
        ) -> None:
            statements.append(statement.lower())

        event.listen(
            harness.database.engine.sync_engine, "before_cursor_execute", capture
        )
        try:
            for index in range(2):
                claim = await uow.execute(
                    lambda: repository.claim((TRASH_PURGE_HANDLER,), uuid4(), LEASE)
                )
                assert claim is not None
                assert (
                    await (await harness.container.get(WorkerHost)).execute_claim(claim)
                ).status == "queued"
                job = await uow.execute(
                    lambda selected=claim: repository.get(selected.job.id)
                )
                assert job.processed == BATCH * (index + 1)
                assert job.total is None
        finally:
            event.remove(
                harness.database.engine.sync_engine, "before_cursor_execute", capture
            )
        assert not any("count(" in sql and table.name in sql for sql in statements)

    run_identity_scenario(scenario, timeout=90)


def test_full_installer_extends_legacy_reverse_indexes_including_polymorphic() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.bootstrap()
        await apply_test_definitions(harness, relation_documents())
        registry = await harness.container.get(Registry)
        async with harness.database.engine.begin() as connection:
            graph = RelationGraph(await registry.all(connection))
            for key in ("tags", "parent"):
                table = relation_table(graph.get(SOURCE, key))
                index = next(iter(table.indexes))
                await connection.run_sync(index.drop)
                old = Index(index.name, *tuple(index.columns)[:-1])
                await connection.run_sync(old.create)
        await harness.install_runtime()
        async with harness.database.engine.connect() as connection:
            for key in ("tags", "parent"):
                table = relation_table(graph.get(SOURCE, key))
                expected = next(iter(table.indexes))
                indexes = await connection.run_sync(read_indexes, table.name)
                actual = next(item for item in indexes if item["name"] == expected.name)
                assert actual["column_names"] == [
                    column.name for column in expected.columns
                ]
        await harness.install_runtime()

    run_identity_scenario(scenario, timeout=60)


@pytest.mark.parametrize(
    "drift",
    [
        "CREATE INDEX unexpected_audit_index ON mp_audit_entry(occurred_at)",
        "ALTER TABLE mp_audit_entry ADD COLUMN unexpected_value text",
        (
            "ALTER TABLE mp_audit_entry ADD CONSTRAINT unexpected_audit_check "
            "CHECK (sequence < 1000000)"
        ),
    ],
)
def test_retention_index_owner_rejects_unexpected_drift(drift: str) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        migration = await migrator(harness)
        await migration.migrate(VERSION)
        async with harness.database.engine.begin() as connection:
            await connection.execute(text(drift))
            unexpected = await connection.run_sync(storage_contract)
        for operation in (migration.plan, migration.migrate):
            with pytest.raises((IdentitySchemaError, ExecutionSchemaError)):
                await operation(VERSION)
            async with harness.database.engine.connect() as connection:
                assert await connection.run_sync(storage_contract) == unexpected

    run_identity_scenario(scenario, timeout=60)


def test_retention_witness_uses_point_index_with_generic_prepared_plan() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        fixture = await seed(harness, 1, 1, 1, owner=admin.id)
        record_id, operation_id = fixture.anchors[0], uuid4()
        async with harness.database.engine.begin() as connection:
            graph = RelationGraph(
                await (await harness.container.get(Registry)).all(connection)
            )
            relation = graph.get(ANCHOR, "owner")
            await connection.execute(
                text("""
                INSERT INTO mp_audit_entry
                  (id,event_type,object_key,record_id,context_json,details_json)
                SELECT md5('proof:'||i)::uuid, 'relation.unlink', :object_key,
                  CAST(:record_id AS uuid), jsonb_build_object(
                    'correlationId',CASE WHEN i=0
                      THEN CAST(:operation_id AS text) ELSE md5('noise:'||i) END,
                    'actorUserId','00000000-0000-4000-8000-000000000001',
                    'effectiveUserId','00000000-0000-4000-8000-000000000001',
                    'origin','maintenance')::text,
                  jsonb_build_object('relationId',CAST(:relation_id AS text),
                    'targetId',CAST(:target_id AS text))::text
                FROM generate_series(0,99999) AS i
            """),
                {
                    "object_key": ANCHOR,
                    "record_id": record_id,
                    "operation_id": str(operation_id),
                    "relation_id": str(relation.id),
                    "target_id": str(admin.id),
                },
            )
            await connection.execute(text("ANALYZE mp_audit_entry"))
        captured: list[tuple[str, dict[str, object]]] = []

        def observe(
            _connection: Connection,
            _cursor: DBAPICursor,
            statement: str,
            parameters: object,
            _context: ExecutionContext,
            _many: object,
        ) -> None:
            if "FROM mp_audit_entry" in statement and "correlationId" in statement:
                assert is_string_object(parameters)
                captured.append((statement, dict(parameters)))

        reader = await harness.container.get(RecordReader)
        visibility = RowVisibility(alternatives=(TargetMatch(relation, (admin.id,)),))
        event.listen(
            harness.database.engine.sync_engine, "before_cursor_execute", observe
        )
        try:
            eligible, witness = await reader.retention_visibility(
                ANCHOR, record_id, operation_id, visibility, removed=True
            )
        finally:
            event.remove(
                harness.database.engine.sync_engine, "before_cursor_execute", observe
            )
        assert eligible
        assert witness == (relation.id, admin.id)
        assert len(captured) == 1
        statement, parameters = captured[0]
        names: list[str] = []

        def parameter(match: re.Match[str]) -> str:
            name = match.group(1)
            if name not in names:
                names.append(name)
            return f"${names.index(name) + 1}"

        prepared = re.sub(r"%\(([^)]+)\)s", parameter, statement)
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                text("SET LOCAL plan_cache_mode=force_generic_plan")
            )
            await connection.execute(text("PREPARE retention_probe AS " + prepared))
            try:
                arguments = ",".join(
                    str(
                        literal(parameters[name]).compile(
                            dialect=connection.dialect,
                            compile_kwargs={"literal_binds": True},
                        )
                    )
                    for name in names
                )
                plan = await connection.scalar(
                    text(
                        "EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) EXECUTE retention_probe("
                        + arguments
                        + ")"
                    )
                )
            finally:
                await connection.execute(text("DEALLOCATE retention_probe"))
        encoded = json.dumps(plan)
        assert "mp_audit_retention_proof" in encoded
        assert '"Node Type": "Seq Scan"' not in encoded
        assert '"Node Type": "Sort"' not in encoded

    run_identity_scenario(scenario, timeout=60)
