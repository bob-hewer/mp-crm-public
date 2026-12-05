"""Redis-free plans for existing COUNT, OFFSET and contains-search SQL."""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from time import perf_counter
from typing import TYPE_CHECKING, cast
from uuid import UUID

import pytest
from sqlalchemy import event, func, select, text, update

from mp_crm.core.contracts import IUnitOfWork
from mp_crm.orm.record_schema_ddl import ensure_trigram_extension
from mp_crm.orm.relations.tables import relation_table
from mp_crm.records.projection import RecordProjection
from mp_crm.records.query import RecordQueryPlan
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.selection import (
    RecordSelection,
    RowVisibility,
    TargetMatch,
)
from mp_crm.records.storage import active_identity_order_index, record_table
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from sqlalchemy.engine import Connection, ExecutionContext

    from mp_crm.records.models import ObjectDefinition, RecordResult
    from mp_crm.relations.models import RelationDefinition
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
PAGE_SIZE = 50
GROUP_COUNT = 100
ARCHIVED_MODULUS = 10
SPARSE_MODULUS = 997
QUERY_SQL_COUNT = 2
WRITE_ROWS = 1000
QUANTITY_BUCKETS = 1000


def definitions() -> list[dict[str, object]]:
    return [
        {
            "formatVersion": 2,
            "key": "QueryGroup",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text", "required": True},
                "records": {"type": "relation_many"},
            },
        },
        {
            "formatVersion": 2,
            "key": "QueryRecord",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text", "required": True},
                "notes": {"type": "long_text"},
                "quantity": {"type": "integer"},
                "group": {"type": "relation"},
            },
            "relations": {
                "group": {
                    "kind": "many_to_one",
                    "sourceField": "group",
                    "target": "QueryGroup",
                    "targetField": "records",
                }
            },
        },
    ]


def fixture_id(kind: str, index: int) -> UUID:
    return UUID(hashlib.md5(f"{kind}:{index}".encode()).hexdigest())  # noqa: S324 - deterministic fixture IDs


async def seed(
    harness: IdentityHarness, size: int
) -> tuple[ObjectDefinition, RelationDefinition]:
    await apply_test_definitions(harness, definitions())
    registry = await harness.container.get(Registry)
    async with harness.database.engine.begin() as connection:
        catalogue = await registry.catalogue(connection)
        record = catalogue.objects["QueryRecord"]
        group = catalogue.objects["QueryGroup"]
        relation = catalogue.relations.get(record.key, "group")
        preparer = connection.dialect.identifier_preparer
        groups_name = preparer.format_table(record_table(group))
        records_name = preparer.format_table(record_table(record))
        edges_name = preparer.format_table(relation_table(relation))
        # Fixture-only bulk insertion does not measure mutation/calculation cost.
        # Production DDL/constraints remain unchanged and all edges have valid FKs.
        await connection.execute(
            text(
                "INSERT INTO record_identity "
                "(id, object_id, version, created_at, updated_at, deleted_at) "
                "SELECT md5('group:' || i)::uuid, CAST(:object_id AS uuid), 1, "
                "'2026-01-01'::timestamptz, '2026-01-01'::timestamptz, NULL "
                "FROM generate_series(0, :groups - 1) AS i"
            ),
            {"object_id": group.id, "groups": GROUP_COUNT},
        )
        await connection.execute(
            text(
                "INSERT INTO " + groups_name + " (record_id, name) "
                "SELECT md5('group:' || i)::uuid, 'Group ' || i "
                "FROM generate_series(0, :groups - 1) AS i"
            ),
            {"groups": GROUP_COUNT},
        )
        await connection.execute(
            text(
                "INSERT INTO record_identity "
                "(id, object_id, version, created_at, updated_at, deleted_at) "
                "SELECT md5('record:' || i)::uuid, CAST(:object_id AS uuid), 1, "
                "'2026-01-01'::timestamptz + i * interval '1 second', "
                "'2026-01-01'::timestamptz + i * interval '1 second', "
                "CASE WHEN i % :archived = 0 "
                "THEN '2026-02-01'::timestamptz ELSE NULL END "
                "FROM generate_series(1, :size) AS i"
            ),
            {
                "object_id": record.id,
                "size": size,
                "archived": ARCHIVED_MODULUS,
            },
        )
        await connection.execute(
            text(
                "INSERT INTO " + records_name + " (record_id, name, notes, quantity) "
                "SELECT md5('record:' || i)::uuid, "
                "CASE WHEN i % :sparse = 0 THEN 'Special_target ' ELSE 'Order ' END "
                "|| lpad(i::text, 8, '0'), "
                "'Live performance session ' || repeat(md5(i::text), 8), i % 1000 "
                "FROM generate_series(1, :size) AS i"
            ),
            {"size": size, "sparse": SPARSE_MODULUS},
        )
        await connection.execute(
            text(
                "INSERT INTO " + edges_name + " (source_id, target_id) "
                "SELECT md5('record:' || i)::uuid, "
                "md5('group:' || (i % :groups))::uuid "
                "FROM generate_series(1, :size) AS i"
            ),
            {"size": size, "groups": GROUP_COUNT},
        )
        for name in ("record_identity", groups_name, records_name, edges_name):
            await connection.execute(text("ANALYZE " + name))
    return record, relation


@dataclass
class CapturedRead:
    statement: str
    parameters: dict[str, object]
    driver_ms: float = 0


class QueryProbe:
    def __init__(self) -> None:
        self.statements: list[str] = []
        self.reads: list[CapturedRead] = []
        self.pending: dict[int, tuple[CapturedRead, float]] = {}

    def started(
        self,
        _connection: Connection,
        _cursor: object,
        statement: str,
        parameters: object,
        context: ExecutionContext,
        many: bool,  # noqa: FBT001 - SQLAlchemy event signature
    ) -> None:
        self.statements.append(statement)
        if many or not statement.startswith("SELECT"):
            return
        if "FROM record_identity JOIN" not in statement:
            return
        assert isinstance(parameters, dict)
        sample = CapturedRead(statement, dict(cast("dict[str, object]", parameters)))
        self.reads.append(sample)
        self.pending[id(context)] = sample, perf_counter()

    def finished(
        self,
        _connection: Connection,
        _cursor: object,
        _statement: str,
        _parameters: object,
        context: ExecutionContext,
        _many: bool,  # noqa: FBT001 - SQLAlchemy event signature
    ) -> None:
        entry = self.pending.pop(id(context), None)
        if entry is not None:
            sample, started = entry
            sample.driver_ms = (perf_counter() - started) * 1000


@dataclass(frozen=True)
class QueryCase:
    name: str
    offset: int = 0
    sort: str | None = None
    search: str | None = None
    selection: RecordSelection | None = None


async def experimental_indexes(
    harness: IdentityHarness, definition: ObjectDefinition, size: int, variant: str
) -> None:
    """Build only disposable-schema indexes; no production configuration change."""
    async with harness.database.engine.begin() as connection:
        namespace = await connection.scalar(select(func.current_schema()))
        assert isinstance(namespace, str)
        assert namespace.startswith("identity_test_")
        if variant != "production":
            # Explicit legacy comparator, exclusively in this harness schema.
            # Current production acceptance keeps its installed canonical index.
            await connection.run_sync(active_identity_order_index.drop)
        else:
            index: object = await connection.scalar(
                text("SELECT to_regclass(:name)::oid::bigint"),
                {"name": str(active_identity_order_index.name)},
            )
            assert isinstance(index, int)
        table_name = connection.dialect.identifier_preparer.format_table(
            record_table(definition)
        )
        started = perf_counter()
        if variant in {"indexed", "combined"}:
            await connection.execute(
                text(
                    "CREATE INDEX fixture_active_identity_order ON record_identity "
                    "(object_id, created_at, id) WHERE deleted_at IS NULL"
                )
            )
        if variant in {"trgm", "combined"}:
            # Reuse the database-scoped extension under its canonical owner;
            # only these experimental indexes belong to the disposable schema.
            await connection.run_sync(ensure_trigram_extension)
            for field in ("name", "notes"):
                await connection.execute(
                    text(
                        "CREATE INDEX fixture_search_"
                        + field
                        + " ON "
                        + table_name
                        + " USING gin ("
                        + field
                        + " public.gin_trgm_ops)"
                    )
                )
        build_ms = (perf_counter() - started) * 1000
        await connection.execute(text("ANALYZE record_identity"))
        await connection.execute(text("ANALYZE " + table_name))
        result = await connection.execute(
            text(
                "SELECT c.relname AS name, pg_relation_size(c.oid) AS bytes "
                "FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
                "WHERE n.nspname = current_schema() AND "
                "(c.relname LIKE 'fixture_%' OR c.relname = :canonical) "
                "ORDER BY c.relname"
            ),
            {"canonical": str(active_identity_order_index.name)},
        )
        sizes = [dict(row) for row in result.mappings()]
    print(  # noqa: T201 - reproducible ignored performance evidence
        json.dumps(
            {
                "case": "index_build",
                "fixtureRows": size,
                "indexVariant": variant,
                "buildWallMs": round(build_ms, 3),
                "indexSizes": sizes,
            }
        )
    )


async def write_cost(
    harness: IdentityHarness, definition: ObjectDefinition, size: int, variant: str
) -> None:
    # Isolate native index maintenance from domain/workflow/HTTP costs. Rollback
    # preserves fixture data. VACUUM afterwards measures pending-list maintenance.
    async with harness.database.engine.connect() as connection:
        table = record_table(definition)
        table_name = connection.dialect.identifier_preparer.format_table(table)
        async with connection.begin() as transaction:
            started = perf_counter()
            result = await connection.execute(
                update(table)
                .where(table.c.quantity < WRITE_ROWS * QUANTITY_BUCKETS // size)
                .values(
                    name=table.c.name + " changed", notes=table.c.notes + " revised"
                )
            )
            native_write_ms = (perf_counter() - started) * 1000
            affected = result.rowcount
            assert affected == WRITE_ROWS
            await transaction.rollback()
    async with harness.database.engine.connect() as connection:
        autocommit = await connection.execution_options(isolation_level="AUTOCOMMIT")
        started = perf_counter()
        await autocommit.execute(text("VACUUM (ANALYZE) " + table_name))
        maintenance_ms = (perf_counter() - started) * 1000
    print(  # noqa: T201 - reproducible ignored performance evidence
        json.dumps(
            {
                "case": "native_write_rollback",
                "fixtureRows": size,
                "indexVariant": variant,
                "affectedRows": affected,
                "nativeWriteWallMs": round(native_write_ms, 3),
                "vacuumWallMs": round(maintenance_ms, 3),
                "scope": (
                    "Native 1000-row UPDATE/rollback; excludes domain mutation cost"
                ),
            }
        )
    )


def cases(size: int, relation: RelationDefinition) -> tuple[QueryCase, ...]:
    allowed = RecordSelection(
        visibility=(
            RowVisibility(
                alternatives=(TargetMatch(relation, (fixture_id("group", 1),)),)
            ),
        )
    )
    return (
        QueryCase("first"),
        QueryCase("deep", offset=size * 8 // 10),
        QueryCase("sort_first", sort="name"),
        QueryCase("sort_deep", offset=size * 8 // 10, sort="name"),
        QueryCase("acl_first", selection=allowed),
        QueryCase("acl_deep", offset=size // 100 - PAGE_SIZE, selection=allowed),
        QueryCase("search_rare", search="special_target"),
        QueryCase("search_common", search="session"),
        QueryCase("search_missing", search="unfindable_marker"),
        QueryCase("acl_search_rare", search="special_target", selection=allowed),
        QueryCase(
            "acl_denied", selection=RecordSelection(visibility=(RowVisibility(),))
        ),
    )


def expected_ids(size: int, case: QueryCase) -> list[UUID]:
    numbers = [number for number in range(1, size + 1) if number % ARCHIVED_MODULUS]
    if case.name == "acl_denied" or case.search == "unfindable_marker":
        return []
    if case.selection is not None:
        numbers = [number for number in numbers if number % GROUP_COUNT == 1]
    if case.search == "special_target":
        numbers = [number for number in numbers if number % SPARSE_MODULUS == 0]
    if case.sort == "name":
        numbers.sort(
            key=lambda number: (
                ("Special_target " if number % SPARSE_MODULUS == 0 else "Order ")
                + f"{number:08}"
            )
        )
    return [
        fixture_id("record", number)
        for number in numbers[case.offset : case.offset + PAGE_SIZE]
    ]


async def explain(harness: IdentityHarness, sample: CapturedRead) -> dict[str, object]:
    async with harness.database.engine.connect() as connection:
        result = await connection.exec_driver_sql(
            "EXPLAIN (ANALYZE, BUFFERS, TIMING FALSE, FORMAT JSON) " + sample.statement,
            sample.parameters,
        )
        payload: object = result.scalar_one()
    assert isinstance(payload, list)
    [document] = cast("list[object]", payload)
    assert isinstance(document, dict)
    return cast("dict[str, object]", document)


async def measure(
    harness: IdentityHarness,
    definition: ObjectDefinition,
    size: int,
    case: QueryCase,
    variant: str,
) -> None:
    reader = await harness.container.get(RecordReader)
    uow = await harness.container.get(IUnitOfWork)
    projection = RecordProjection(
        definition.id, frozenset({definition.field("name").id})
    )

    async def operation() -> tuple[list[RecordResult], int]:
        # Same list/count pair and UoW shape as AuthorizedRecordQueries.page.
        rows = await reader.list(
            definition.key,
            PAGE_SIZE,
            case.offset,
            sort_field=case.sort,
            search=case.search,
            search_fields=("name", "notes"),
            selection=case.selection,
            projection=projection,
        )
        count = await reader.count(
            definition.key,
            search=case.search,
            search_fields=("name", "notes"),
            selection=case.selection,
        )
        return rows, count

    probe = QueryProbe()
    engine = harness.database.engine.sync_engine
    event.listen(engine, "before_cursor_execute", probe.started)
    event.listen(engine, "after_cursor_execute", probe.finished)
    started = perf_counter()
    try:
        rows, count = await uow.execute(operation, read=True)
    finally:
        wall_ms = (perf_counter() - started) * 1000
        event.remove(engine, "before_cursor_execute", probe.started)
        event.remove(engine, "after_cursor_execute", probe.finished)
    assert len(probe.reads) == QUERY_SQL_COUNT
    assert not probe.pending
    assert len(rows) == min(PAGE_SIZE, max(count - case.offset, 0))
    assert [row.id for row in rows] == expected_ids(size, case)
    if case.name in {"first", "deep", "sort_first", "sort_deep", "search_common"}:
        assert count == size - size // ARCHIVED_MODULUS
    elif case.name in {"acl_first", "acl_deep"}:
        assert count == size // GROUP_COUNT
    elif case.name in {"search_missing", "acl_denied"}:
        assert count == 0
    if case.selection is not None and case.name != "acl_denied":
        for row in rows:
            numeric = int(cast("str", row.values["name"]).split()[-1])
            assert numeric % GROUP_COUNT == 1
    if case.name in {"search_rare", "acl_search_rare"}:
        assert all("Special_target" in cast("str", row.values["name"]) for row in rows)
    plans = [await explain(harness, sample) for sample in probe.reads]
    print(  # noqa: T201 - reproducible ignored performance evidence
        json.dumps(
            {
                "case": case.name,
                "fixtureRows": size,
                "indexVariant": variant,
                "recordRows": count,
                "returnedRows": len(rows),
                "offset": case.offset,
                "operationWallMs": round(wall_ms, 3),
                "sqlCount": len(probe.statements),
                "querySqlCount": len(probe.reads),
                "redis": "not configured",
                "scope": (
                    "Existing list/count SQL; excludes HTTP/authorization compilation"
                ),
                "planSemantics": (
                    "Separate warm EXPLAIN replay, not original query timing"
                ),
                "queries": [
                    {
                        "kind": kind,
                        "signature": hashlib.sha256(
                            sample.statement.encode()
                        ).hexdigest(),
                        "driverWallMs": round(sample.driver_ms, 3),
                        "sql": sample.statement,
                        "explain": plan,
                    }
                    for kind, sample, plan in zip(
                        ("list", "count"), probe.reads, plans, strict=True
                    )
                ],
            }
        )
    )


@pytest.mark.parametrize("size", [10_000, 100_000])
@pytest.mark.parametrize(
    "variant", ["legacy", "indexed", "trgm", "combined", "production"]
)
def test_existing_record_list_count_and_search_scaling(size: int, variant: str) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        definition, relation = await seed(harness, size)
        await experimental_indexes(harness, definition, size, variant)
        for case in cases(size, relation):
            await measure(harness, definition, size, case, variant)
        await write_cost(harness, definition, size, variant)

    # The measured plans include real 100,000-row index builds and write cost.
    run_identity_scenario(scenario, timeout=180)


@pytest.mark.parametrize("requested", [50, 200])
def test_typed_page_read_budget_with_ten_thousand_records(requested: int) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        size = 10_000
        definition, _ = await seed(harness, size)
        reader = await harness.container.get(RecordReader)
        uow = await harness.container.get(IUnitOfWork)
        plan = RecordQueryPlan(definition, RecordSelection())
        projection = RecordProjection(
            definition.id, frozenset({definition.field("name").id})
        )
        probe = QueryProbe()
        engine = harness.database.engine.sync_engine
        event.listen(engine, "before_cursor_execute", probe.started)
        event.listen(engine, "after_cursor_execute", probe.finished)

        async def operation() -> list[UUID]:
            ids: list[UUID] = []
            while len(ids) < requested:
                page, total = await reader.page(
                    plan, min(100, requested - len(ids)), len(ids), projection
                )
                assert total == size - size // ARCHIVED_MODULUS
                ids.extend(row.id for row in page)
            return ids

        started = perf_counter()
        try:
            ids = await uow.execute(operation, read=True)
        finally:
            elapsed = (perf_counter() - started) * 1000
            event.remove(engine, "before_cursor_execute", probe.started)
            event.remove(engine, "after_cursor_execute", probe.finished)
        expected = [fixture_id("record", i) for i in range(1, size + 1) if i % 10]
        assert ids == expected[:requested]
        pages = (requested + 99) // 100
        assert len(probe.reads) == pages * QUERY_SQL_COUNT
        print(  # noqa: T201 - sanitized query-plan evidence
            json.dumps(
                {
                    "case": "typed_pages",
                    "fixtureRows": size,
                    "requestedRows": requested,
                    "pages": pages,
                    "pageCap": 100,
                    "operationWallMs": round(elapsed, 3),
                    "querySqlCount": len(probe.reads),
                    "scope": "Reader/UoW; excludes HTTP and IAM compilation",
                    "plans": [await explain(harness, read) for read in probe.reads],
                }
            )
        )

    run_identity_scenario(scenario)
