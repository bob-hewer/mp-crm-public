"""Redis-free SQL baseline for related calculation reads and materialization."""

from __future__ import annotations

import hashlib
import json
from collections import Counter
from dataclasses import replace
from decimal import Decimal
from time import perf_counter
from typing import TYPE_CHECKING, cast
from unittest.mock import patch
from uuid import uuid4

import pytest
from sqlalchemy import event, insert, select

from mp_crm.calculations.engine import MAX_RECORDS, CalculationEngine
from mp_crm.calculations.errors import CalculationError, CalculationLimitError
from mp_crm.calculations.i_runtime import ICalculationRuntime
from mp_crm.calculations.interpreter import Budget, evaluate
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.orm.calculations.data_source import CalculationDataSource
from mp_crm.orm.calculations.runtime import CalculationRuntime
from mp_crm.orm.execution.tables import audit
from mp_crm.orm.relations.tables import relation_table
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.reader import RecordReader
from mp_crm.records.serialization import record_payload
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.models import RecordReference
from tests.test_calculations_metadata import relation_documents, scalar_document
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Mapping, Sequence
    from datetime import datetime

    from sqlalchemy.engine import Connection, ExecutionContext

    from mp_crm.calculations.ast_nodes import Program
    from mp_crm.calculations.paths import PathStep
    from mp_crm.records.models import ObjectDefinition, RecordResult
    from mp_crm.records.task_deadline import ScheduleOrigin
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


class CalculationProbe:
    def __init__(self, harness: IdentityHarness) -> None:
        self.harness = harness
        self.statements: list[str] = []
        self.record_calls: Counter[RecordReference] = Counter()
        self.batches: list[tuple[RecordReference, ...]] = []
        self.related_calls: Counter[tuple[RecordReference, str]] = Counter()
        self.budget_spent = 0
        self.phase = "application"
        self.phase_sql: Counter[str] = Counter()
        self.phase_records: Counter[str] = Counter()
        self.phase_budget: Counter[str] = Counter()
        self.phase_formulas: Counter[str] = Counter()
        self.phase_wall: dict[str, float] = {}

    def observe(
        self,
        _connection: Connection,
        _cursor: object,
        statement: str,
        _parameters: object,
        _context: ExecutionContext,
        _many: bool,  # noqa: FBT001 - SQLAlchemy callback signature
    ) -> None:
        self.statements.append(statement)
        self.phase_sql[self.phase] += 1

    async def in_phase[T](self, phase: str, operation: Callable[[], Awaitable[T]]) -> T:
        previous, started = self.phase, perf_counter()
        self.phase = phase
        try:
            return await operation()
        finally:
            self.phase_wall[phase] = (
                self.phase_wall.get(phase, 0) + (perf_counter() - started) * 1000
            )
            self.phase = previous

    async def run[T](self, name: str, operation: Callable[[], Awaitable[T]]) -> T:
        original_record = CalculationDataSource.record
        original_batch = CalculationDataSource.records_by_reference
        original_related = CalculationDataSource.related_many
        original_spend = Budget.spend
        original_changed = CalculationRuntime.changed
        original_read = CalculationRuntime.read

        async def record(
            source: CalculationDataSource, reference: RecordReference
        ) -> RecordResult | None:
            self.record_calls[reference] += 1
            self.phase_records[self.phase] += 1
            return await original_record(source, reference)

        async def related(
            source: CalculationDataSource,
            references: tuple[RecordReference, ...],
            step: PathStep,
            *,
            include_archived: bool = False,
        ) -> dict[RecordReference, tuple[RecordReference, ...]]:
            for reference in references:
                self.related_calls[(reference, step.field_key)] += 1
            return await original_related(
                source, references, step, include_archived=include_archived
            )

        async def batch(
            source: CalculationDataSource, references: tuple[RecordReference, ...]
        ) -> dict[RecordReference, RecordResult | None]:
            self.batches.append(references)
            return await original_batch(source, references)

        def spend(budget: Budget, amount: int = 1) -> None:
            self.budget_spent += amount
            self.phase_budget[self.phase] += amount
            original_spend(budget, amount)

        async def changed(  # noqa: PLR0913 - mirrors the instrumented runtime call
            runtime: CalculationRuntime,
            sources: frozenset[RecordReference],
            preserve: frozenset[RecordReference],
            *,
            changed_fields: Mapping[RecordReference, frozenset[str]] | None = None,
            schedule_origin: ScheduleOrigin | None = None,
            initial_empty_schedule: bool = False,
            new_record: RecordReference | None = None,
        ) -> None:
            await self.in_phase(
                "invalidation/materialization",
                lambda: original_changed(
                    runtime,
                    sources,
                    preserve,
                    changed_fields=changed_fields,
                    schedule_origin=schedule_origin,
                    initial_empty_schedule=initial_empty_schedule,
                    new_record=new_record,
                ),
            )

        async def read(
            runtime: CalculationRuntime,
            rows: Sequence[RecordResult],
            *,
            raw_definition: ObjectDefinition | None = None,
            outputs: frozenset[str] | None = None,
        ) -> tuple[RecordResult, ...]:
            return await self.in_phase(
                "virtualRead",
                lambda: original_read(
                    runtime, rows, raw_definition=raw_definition, outputs=outputs
                ),
            )

        def formula(
            program: Program,
            inputs: Mapping[str, object],
            budget: Budget,
            *,
            strict_arithmetic: bool = False,
            evaluation_time: datetime | None = None,
        ) -> object:
            self.phase_formulas[self.phase] += 1
            return evaluate(
                program,
                inputs,
                budget,
                strict_arithmetic=strict_arithmetic,
                evaluation_time=evaluation_time,
            )

        engine = self.harness.database.engine.sync_engine
        event.listen(engine, "before_cursor_execute", self.observe)
        started = perf_counter()
        try:
            with (
                patch.object(CalculationDataSource, "record", record),
                patch.object(CalculationDataSource, "records_by_reference", batch),
                patch.object(CalculationDataSource, "related_many", related),
                patch.object(Budget, "spend", spend),
                patch.object(CalculationRuntime, "changed", changed),
                patch.object(CalculationRuntime, "read", read),
                patch("mp_crm.calculations.engine.evaluate", formula),
            ):
                result = await operation()
        finally:
            event.remove(engine, "before_cursor_execute", self.observe)
        signatures = Counter(self.statements)
        print(  # noqa: T201 - comparable calculation SQL baseline
            json.dumps(
                {
                    "case": name,
                    "wallMs": round((perf_counter() - started) * 1000, 2),
                    "sqlCount": len(self.statements),
                    "sourceRecordCalls": sum(self.record_calls.values()),
                    "sourceRecords": len(self.record_calls),
                    "sourceBatchCalls": len(self.batches),
                    "batchSizes": [len(batch) for batch in self.batches],
                    "sourceRelatedCalls": sum(self.related_calls.values()),
                    "uniqueRelationAnchors": len(self.related_calls),
                    "budgetSpent": self.budget_spent,
                    "formulaEvaluations": sum(self.phase_formulas.values()),
                    "phases": {
                        phase: {
                            "sql": self.phase_sql[phase],
                            "sourceRecordCalls": self.phase_records[phase],
                            "formulas": self.phase_formulas[phase],
                            "budgetSpent": self.phase_budget[phase],
                            "wallMs": round(self.phase_wall.get(phase, 0), 2),
                        }
                        for phase in self.phase_sql
                    },
                    "lockingSelects": sum(
                        "FOR UPDATE" in sql for sql in self.statements
                    ),
                    "repeatedSql": sorted(
                        [
                            {
                                "signature": hashlib.sha256(sql.encode()).hexdigest()[
                                    :12
                                ],
                                "count": count,
                            }
                            for sql, count in signatures.items()
                            if count > 1
                        ],
                        key=lambda item: -int(item["count"]),
                    ),
                }
            )
        )
        return result


async def seed_project(harness: IdentityHarness, related_count: int) -> RecordResult:
    await apply_test_definitions(harness, relation_documents())
    writer = await harness.container.get(RecordWriter)
    project = await writer.create("CalcProject", {"name": "Project"})
    items = [
        await writer.create(
            "CalcItem",
            {
                "name": f"Item {index}",
                "amount": "2.50",
                "status": "paid" if index % 2 == 0 else "open",
            },
        )
        for index in range(related_count)
    ]
    runtime = await harness.container.get(ICalculationRuntime)
    uow = await harness.container.get(IUnitOfWork)
    raw = await harness.container.get(SqlAlchemyUnitOfWork)

    async def link_fixture() -> None:
        catalogue = await runtime.catalogue()
        source = CalculationDataSource(raw.session, catalogue)
        edges = relation_table(catalogue.relations.get("CalcItem", "project"))
        if items:
            await source.executor.execute(
                insert(edges),
                [{"source_id": item.id, "target_id": project.id} for item in items],
            )
        reference = RecordReference("CalcProject", project.id)
        await runtime.changed(frozenset({reference}), frozenset())

    await uow.execute(link_fixture)
    return project


@pytest.mark.parametrize("related_count", [1, 10])
def test_related_calculation_read_baseline(related_count: int) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        project = await seed_project(harness, related_count)
        reader = await harness.container.get(RecordReader)
        probe = CalculationProbe(harness)
        [shown] = await probe.run(
            f"virtualRollup/{related_count}", lambda: reader.list("CalcProject", 100, 0)
        )
        assert shown.id == project.id
        assert shown.values["paidTotal"] == Decimal("2.50") * ((related_count + 1) // 2)
        assert shown.values["total"] == Decimal("2.50") * related_count
        assert shown.values["count"] == related_count
        assert probe.record_calls == {}
        assert [len(batch) for batch in probe.batches] == [related_count]
        assert probe.phase_sql["virtualRead"] == 1 + len(probe.batches) + sum(
            probe.related_calls.values()
        )
        assert sum("mp_calculation_pending" in sql for sql in probe.statements) == 1
        assert probe.budget_spent == (7 if related_count == 1 else 38)

    run_identity_scenario(scenario)


def test_raw_batches_group_objects_and_preserve_missing_deleted_rows() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        project = await seed_project(harness, 0)
        writer = await harness.container.get(RecordWriter)
        item = await writer.create(
            "CalcItem", {"name": "Archived", "amount": "2.50", "status": "paid"}
        )
        deleted = await writer.archive("CalcItem", item.id, item.version)
        runtime = await harness.container.get(ICalculationRuntime)
        uow = await harness.container.get(IUnitOfWork)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        root = RecordReference("CalcProject", project.id)
        child = RecordReference("CalcItem", item.id)
        missing = RecordReference("CalcItem", uuid4())
        wrong_object = RecordReference("CalcItem", project.id)

        async def operation() -> None:
            catalogue = await runtime.catalogue()
            source = CalculationDataSource(raw.session, catalogue)
            probe = CalculationProbe(harness)
            rows = await probe.run(
                "rawBatch/mixedObjects",
                lambda: source.records_by_reference(
                    (root, child, root, missing, wrong_object)
                ),
            )
            assert len(probe.statements) == len({root.object_key, child.object_key})
            assert list(rows) == [root, child, missing, wrong_object]
            assert rows[missing] is None
            assert rows[wrong_object] is None
            stored = rows[child]
            assert stored is not None
            assert stored.deleted_at == deleted.deleted_at
            assert stored.values["amount"] == Decimal("2.50")
            assert set(stored.values) == {
                field.key
                for field in catalogue.objects["CalcItem"].fields
                if not field.archived
                and field.type not in {"relation", "relation_many"}
            }
            assert await source.records_by_reference(()) == {}
            duplicate = (root,) * (MAX_RECORDS + 1)
            assert list(await source.records_by_reference(duplicate)) == [root]
            with pytest.raises(CalculationLimitError, match="1000 related records"):
                await source.records_by_reference(
                    tuple(
                        RecordReference("CalcItem", uuid4())
                        for _ in range(MAX_RECORDS + 1)
                    )
                )

        await uow.execute(operation, read=True)

    run_identity_scenario(scenario)


@pytest.mark.parametrize(
    "values", [{}, {"quantity": None, "price": None, "total": None}]
)
def test_virtual_read_keeps_authoritative_raw_inputs(values: dict[str, None]) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        document = scalar_document({"enabled": True, "expression": "quantity * price"})
        fields = cast("dict[str, object]", document["fields"])
        fields["total"] = {
            "type": "decimal",
            "storage": "virtual",
            "formula": {"enabled": True, "expression": "quantity * price"},
        }
        await apply_test_definitions(harness, [document])
        writer = await harness.container.get(RecordWriter)
        inputs = ((2, "2.50"), (3, "4.00"), (1, "8.00"))
        rows = [
            await writer.create(
                "CalcScalar", {"name": "Raw", "quantity": quantity, "price": price}
            )
            for quantity, price in inputs
        ]
        runtime = await harness.container.get(ICalculationRuntime)
        uow = await harness.container.get(IUnitOfWork)

        async def operation() -> None:
            await runtime.catalogue()
            probe = CalculationProbe(harness)
            shown = await probe.run(
                "virtualRead/partialInputs",
                lambda: runtime.read(
                    tuple(replace(row, values=dict(values)) for row in rows)
                ),
            )
            assert tuple(row.values["total"] for row in shown) == tuple(
                quantity * Decimal(price) for quantity, price in inputs
            )
            assert [len(batch) for batch in probe.batches] == [len(rows)]
            assert not probe.record_calls
            assert len(probe.statements) == 1 + len({row.object_key for row in rows})
            assert sum("mp_calculation_pending" in sql for sql in probe.statements) == 1

        await uow.execute(operation, read=True)

    run_identity_scenario(scenario)


@pytest.mark.parametrize("field", ["quantity", "name"])
def test_materialization_read_baseline(field: str) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        document = scalar_document({"enabled": True, "expression": "quantity * price"})
        fields = cast("dict[str, object]", document["fields"])
        fields["virtualTotal"] = {
            "type": "decimal",
            "storage": "virtual",
            "formula": {"enabled": True, "expression": "total + 1"},
        }
        await apply_test_definitions(harness, [document])
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(
            "CalcScalar", {"name": "A", "quantity": 2, "price": "2.50"}
        )
        values: dict[str, object] = {field: 3 if field == "quantity" else "B"}
        probe = CalculationProbe(harness)
        changed = await probe.run(
            f"scalarMutation/{field}",
            lambda: writer.update("CalcScalar", row.id, row.version, values),
        )
        expected = Decimal("7.50") if field == "quantity" else Decimal("5.00")
        assert changed.values["total"] == expected
        assert changed.values["virtualTotal"] == expected + 1
        assert changed.version == row.version + 1
        assert not probe.record_calls
        assert len(probe.batches) == 1 + int(field == "quantity")
        assert all(
            batch == (RecordReference(row.object_key, row.id),)
            for batch in probe.batches
        )
        assert probe.phase_records["invalidation/materialization"] <= 1
        assert any("FOR UPDATE" in sql for sql in probe.statements)

    run_identity_scenario(scenario)


@pytest.mark.parametrize("rollback", [False, True])
def test_materialized_audit_snapshots_and_rollback_are_exact(*, rollback: bool) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        project = await seed_project(harness, 1)
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        runtime = await harness.container.get(ICalculationRuntime)
        uow = await harness.container.get(IUnitOfWork)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        root = RecordReference("CalcProject", project.id)
        [child] = await reader.list("CalcItem", 100, 0)

        async def snapshot() -> RecordResult:
            source = CalculationDataSource(raw.session, await runtime.catalogue())
            row = await source.record(root)
            assert row is not None
            return row

        async def history() -> tuple[str, ...]:
            async with harness.database.engine.connect() as connection:
                return tuple(
                    (
                        await connection.execute(
                            select(audit.c.details_json)
                            .where(
                                audit.c.object_key == root.object_key,
                                audit.c.record_id == root.record_id,
                            )
                            .order_by(audit.c.sequence)
                        )
                    ).scalars()
                )

        before = await uow.execute(snapshot, read=True)
        original_history = await history()

        async def operation() -> None:
            await writer.update("CalcItem", child.id, child.version, {"amount": "5.00"})
            if rollback:
                message = "Rollback after materialization"
                raise CalculationError(message)

        if rollback:
            with pytest.raises(
                CalculationError, match="Rollback after materialization"
            ):
                await uow.execute(operation)
            assert await uow.execute(snapshot, read=True) == before
            assert await history() == original_history
            return

        await uow.execute(operation)
        after = await uow.execute(snapshot, read=True)
        assert after.version == before.version + 1
        current_history = await history()
        assert len(current_history) == len(original_history) + 1
        change = json.loads(current_history[-1])
        assert change["before"] == record_payload(before)
        assert change["after"] == record_payload(after)
        assert change["changedFields"] == ["total", "updatedAt"]
        assert change["calculated"] is True

    run_identity_scenario(scenario)


def test_sibling_calculations_reuse_relation_query_with_fresh_next_engine() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        project = await seed_project(harness, 10)
        runtime = await harness.container.get(ICalculationRuntime)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        uow = await harness.container.get(IUnitOfWork)
        reference = RecordReference("CalcProject", project.id)

        async def operation() -> None:
            catalogue = await runtime.catalogue()
            source = CalculationDataSource(raw.session, catalogue)
            probe = CalculationProbe(harness)

            async def evaluate_siblings() -> None:
                engine = CalculationEngine(catalogue, source)
                assert await engine.value(reference, "total") == Decimal("25.00")
                assert await engine.value(reference, "count") == 10  # noqa: PLR2004
                assert await engine.value(reference, "paidTotal") == Decimal("12.50")

            await probe.run("sharedRelation/siblings", evaluate_siblings)
            assert probe.related_calls[(reference, "items")] == 1
            fresh = CalculationProbe(harness)
            await fresh.run("sharedRelation/freshEngine", evaluate_siblings)
            assert fresh.related_calls[(reference, "items")] == 1
            assert fresh.budget_spent == probe.budget_spent

        await uow.execute(operation, read=True)

    run_identity_scenario(scenario)
