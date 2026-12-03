"""Same-fixture PostgreSQL equivalence of root batching and historical traversal."""

from __future__ import annotations

import json
from collections import Counter
from dataclasses import dataclass, field
from datetime import UTC, datetime, tzinfo
from decimal import Decimal
from time import perf_counter
from typing import TYPE_CHECKING
from uuid import UUID

import pytest
from sqlalchemy import Table, event, update

from mp_crm.calculations.engine import MAX_RECORDS, CalculationEngine
from mp_crm.calculations.errors import CalculationError
from mp_crm.calculations.interpreter import Budget
from mp_crm.orm.calculations import data_source as source_module
from mp_crm.orm.calculations import materializer as materializer_module
from mp_crm.orm.calculations.data_source import CalculationDataSource
from mp_crm.orm.calculations.locking import lock_calculations
from mp_crm.orm.calculations.materializer import MaterializationPlan, materialize
from mp_crm.records.registry import Registry
from mp_crm.records.storage import identity_table, record_table
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.models import RecordReference
from tests.test_calculations_metadata import scalar_document
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from sqlalchemy import MetaData
    from sqlalchemy.engine import Connection, ExecutionContext
    from sqlalchemy.ext.asyncio import AsyncConnection

    from mp_crm.calculations.catalogue import CalculationCatalogue
    from mp_crm.records.models import ObjectDefinition, RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
NOW = datetime(2026, 10, 5, 12, 0, tzinfo=UTC)
ROOTS = 6
UPDATED_VERSION = 2


class FixedClock(datetime):
    @classmethod
    def now(cls, tz: tzinfo | None = None) -> datetime:
        return NOW if tz is None else NOW.astimezone(tz)


class HistoricalTraversal(CalculationEngine):
    """Suppress ONLY the new root prefetch, retaining old nested relation batching."""

    first_prefetch = True

    async def prefetch(self, references: tuple[RecordReference, ...]) -> None:
        if self.first_prefetch:
            self.first_prefetch = False
            return
        await super().prefetch(references)


@dataclass
class Trace:
    statements: list[str] = field(default_factory=list[str])
    tables: list[Table] = field(default_factory=list[Table])

    def before(
        self,
        _connection: Connection,
        _cursor: object,
        statement: str,
        _parameters: object,
        _context: ExecutionContext,
        _many: object,
    ) -> None:
        self.statements.append(statement)

    def table(
        self, definition: ObjectDefinition, metadata: MetaData | None = None
    ) -> Table:
        table = record_table(definition, metadata)
        self.tables.append(table)
        return table

    @property
    def reads(self) -> int:
        return sum(statement.startswith("SELECT ") for statement in self.statements)

    @property
    def writes(self) -> tuple[str, ...]:
        return tuple(
            statement
            for statement in self.statements
            if statement.startswith("UPDATE ")
        )


@dataclass(frozen=True)
class Outcome:
    rows: tuple[RecordResult, ...]
    budget: int
    error: tuple[type[CalculationError], str] | None
    trace: Trace
    milliseconds: float


async def fixture(
    harness: IdentityHarness, *, expression: str = "quantity * price", objects: int = 1
) -> tuple[RecordReference, ...]:
    documents: list[dict[str, object]] = []
    for index in range(objects):
        document = scalar_document({"enabled": True, "expression": expression})
        document["key"] = f"Batch{index}"
        documents.append(document)
    await apply_test_definitions(harness, documents)
    writer = await harness.container.get(RecordWriter)
    references: list[RecordReference] = []
    for index in range(ROOTS):
        row = await writer.create(
            f"Batch{index % objects}",
            {"name": f"Row {index}", "quantity": 2, "price": "3.25"},
        )
        references.append(RecordReference(row.object_key, row.id))
    return tuple(sorted(references))


async def clear_results(
    connection: AsyncConnection, catalogue: CalculationCatalogue
) -> None:
    for key in catalogue.objects:
        if key.startswith("Batch"):
            await connection.execute(
                update(record_table(catalogue.objects[key])).values(total=None)
            )


async def rows(
    connection: AsyncConnection,
    catalogue: CalculationCatalogue,
    references: tuple[RecordReference, ...],
) -> tuple[RecordResult, ...]:
    found = await CalculationDataSource(connection, catalogue).records_by_reference(
        references
    )
    return tuple(
        row for reference in references if (row := found[reference]) is not None
    )


async def compare(
    connection: AsyncConnection,
    catalogue: CalculationCatalogue,
    plan: MaterializationPlan,
    references: tuple[RecordReference, ...],
    *,
    budget: int = 20000,
) -> tuple[Outcome, Outcome]:
    outcomes: list[Outcome] = []
    original = await rows(connection, catalogue, references)
    for implementation in (HistoricalTraversal, CalculationEngine):
        trace = Trace()
        work = Budget(budget)
        error: tuple[type[CalculationError], str] | None = None
        savepoint = await connection.begin_nested()
        try:
            event.listen(
                connection.sync_connection, "before_cursor_execute", trace.before
            )
            started = perf_counter()
            try:
                with pytest.MonkeyPatch.context() as patch:
                    patch.setattr(
                        materializer_module, "CalculationEngine", implementation
                    )
                    patch.setattr(materializer_module, "datetime", FixedClock)
                    patch.setattr(source_module, "record_table", trace.table)
                    try:
                        await materialize(
                            CalculationDataSource(connection, catalogue),
                            catalogue,
                            plan,
                            budget=work,
                        )
                    except CalculationError as failure:
                        error = (type(failure), str(failure))
            finally:
                elapsed = (perf_counter() - started) * 1000
                event.remove(
                    connection.sync_connection,
                    "before_cursor_execute",
                    trace.before,
                )
            outcomes.append(
                Outcome(
                    await rows(connection, catalogue, references),
                    work.remaining,
                    error,
                    trace,
                    elapsed,
                )
            )
        finally:
            await savepoint.rollback()
        assert await rows(connection, catalogue, references) == original
    before, after = outcomes
    assert before.rows == after.rows
    assert before.budget == after.budget
    assert before.error == after.error
    assert before.trace.writes == after.trace.writes
    return before, after


@pytest.mark.parametrize("objects", [1, 2])
def test_same_fixture_reduces_reads_without_changing_results_or_versions(
    objects: int,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        references = await fixture(harness, objects=objects)
        registry = await harness.container.get(Registry)
        async with harness.database.engine.begin() as connection:
            await lock_calculations(connection)
            catalogue = await registry.catalogue(connection)
            await clear_results(connection, catalogue)
            before, after = await compare(
                connection,
                catalogue,
                MaterializationPlan(references=frozenset(references)),
                references,
            )
            assert after.error is None
            assert all(row.values["total"] == Decimal("6.50") for row in after.rows)
            assert all(
                row.version == UPDATED_VERSION and row.updated_at == NOW
                for row in after.rows
            )
            assert "FOR UPDATE" in before.trace.statements[0]
            assert "FOR UPDATE" in after.trace.statements[0]
            assert before.trace.reads == ROOTS + 1
            assert after.trace.reads == objects + 1
            assert len(before.trace.writes) == len(after.trace.writes) == objects + 1
            assert len(before.trace.tables) == ROOTS + objects
            assert len(after.trace.tables) == objects * 2
            # Bulk reads finish before any typed or identity UPDATE.
            assert after.trace.statements[: objects + 1] == [
                statement
                for statement in after.trace.statements
                if statement.startswith("SELECT ")
            ]
            print(  # noqa: T201 - exact same-fixture SQL evidence for coordinator review.
                json.dumps(
                    {
                        "scenario": f"6 roots / {objects} object groups",
                        "redis": "not configured",
                        "legacy": {
                            "sql": len(before.trace.statements),
                            "tables": len(before.trace.tables),
                            "ms": round(before.milliseconds, 3),
                        },
                        "batched": {
                            "sql": len(after.trace.statements),
                            "tables": len(after.trace.tables),
                            "ms": round(after.milliseconds, 3),
                        },
                        "sqlSignaturesBefore": dict(Counter(before.trace.statements)),
                        "sqlSignaturesAfter": dict(Counter(after.trace.statements)),
                    }
                )
            )

    run_identity_scenario(scenario)


def test_missing_archive_affected_fields_and_versions_are_equivalent() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        references = await fixture(harness)
        missing = RecordReference("Batch0", UUID(int=0))
        registry = await harness.container.get(Registry)
        async with harness.database.engine.begin() as connection:
            await lock_calculations(connection)
            catalogue = await registry.catalogue(connection)
            await clear_results(connection, catalogue)
            await connection.execute(
                update(identity_table)
                .where(identity_table.c.id == references[0].record_id)
                .values(deleted_at=NOW)
            )
            original = await rows(connection, catalogue, references)
            preserve = frozenset({references[0], references[1]})
            fields = {
                references[2]: frozenset[str](),
                references[3]: frozenset({"name"}),
            }
            _, after = await compare(
                connection,
                catalogue,
                MaterializationPlan(
                    references=frozenset((*references, missing)),
                    preserve=preserve,
                    fields=fields,
                ),
                (*references, missing),
            )
            assert after.error is None
            for index, row in enumerate(after.rows):
                changed = index not in {2, 3}
                assert row.values["total"] == (Decimal("6.50") if changed else None)
                increment = int(changed and references[index] not in preserve)
                assert row.version == original[index].version + increment
                assert row.updated_at == (
                    NOW if increment else original[index].updated_at
                )
            assert after.rows[0].deleted_at == NOW
            # Four typed results share one UPDATE; two version bumps share another.
            typed_and_identity_updates = 2
            assert len(after.trace.writes) == typed_and_identity_updates

    run_identity_scenario(scenario)


@pytest.mark.parametrize("remaining", [0, 1, 8])
def test_budget_failure_preserves_budget_and_never_writes(remaining: int) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        references = await fixture(harness)
        registry = await harness.container.get(Registry)
        async with harness.database.engine.begin() as connection:
            catalogue = await registry.catalogue(connection)
            await clear_results(connection, catalogue)
            original = await rows(connection, catalogue, references)
            _, after = await compare(
                connection,
                catalogue,
                MaterializationPlan(references=frozenset(references)),
                references,
                budget=remaining,
            )
            assert after.error is not None
            assert after.error[1] == "Calculation work budget exhausted"
            assert after.budget == -1
            assert after.rows == original
            assert after.trace.writes == ()

    run_identity_scenario(scenario)


@pytest.mark.parametrize("failing_index", [0, 4])
def test_formula_failure_order_has_no_partial_result_or_version_writes(
    failing_index: int,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        references = await fixture(harness, expression="length(left(name, quantity))")
        registry = await harness.container.get(Registry)
        async with harness.database.engine.begin() as connection:
            catalogue = await registry.catalogue(connection)
            await clear_results(connection, catalogue)
            table = record_table(catalogue.objects["Batch0"])
            await connection.execute(
                update(table)
                .where(table.c.record_id == references[failing_index].record_id)
                .values(quantity=-1)
            )
            original = await rows(connection, catalogue, references)
            _, after = await compare(
                connection,
                catalogue,
                MaterializationPlan(references=frozenset(references)),
                references,
            )
            assert after.error is not None
            assert after.error[1] == "Function requires a nonnegative integer"
            assert after.rows == original
            assert after.trace.writes == ()

    run_identity_scenario(scenario)


def test_empty_and_unchanged_materialization_do_not_write() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        references = await fixture(harness)
        registry = await harness.container.get(Registry)
        async with harness.database.engine.begin() as connection:
            catalogue = await registry.catalogue(connection)
            _, empty = await compare(
                connection,
                catalogue,
                MaterializationPlan(references=frozenset()),
                references,
                budget=0,
            )
            assert empty.error is None
            assert empty.budget == 0
            assert empty.trace.statements == []
            _, unchanged = await compare(
                connection,
                catalogue,
                MaterializationPlan(objects=frozenset({"Batch0"})),
                references,
            )
            assert unchanged.error is None
            assert unchanged.trace.writes == ()

    run_identity_scenario(scenario)


@pytest.mark.parametrize("count", [MAX_RECORDS, MAX_RECORDS + 1])
def test_missing_root_limit_and_visits_remain_bounded(count: int) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await apply_test_definitions(
            harness,
            [scalar_document({"enabled": True, "expression": "quantity * price"})],
        )
        references = tuple(
            RecordReference("CalcScalar", UUID(int=index)) for index in range(count)
        )
        registry = await harness.container.get(Registry)
        async with harness.database.engine.begin() as connection:
            catalogue = await registry.catalogue(connection)
            before, after = await compare(
                connection,
                catalogue,
                MaterializationPlan(references=frozenset(references)),
                (),
                budget=MAX_RECORDS,
            )
            assert after.trace.writes == ()
            if count == MAX_RECORDS:
                assert after.error is None
                assert after.budget == 0
                assert "FOR UPDATE" in before.trace.statements[0]
                assert "FOR UPDATE" in after.trace.statements[0]
                assert before.trace.reads == MAX_RECORDS + 1
                assert after.trace.reads == 1 + 1
            else:
                assert after.error is not None
                assert (
                    after.error[1]
                    == "One synchronous rebuild exceeds 1000 candidate records"
                )
                assert after.budget == MAX_RECORDS
                assert before.trace.statements == after.trace.statements == []

    run_identity_scenario(scenario)
