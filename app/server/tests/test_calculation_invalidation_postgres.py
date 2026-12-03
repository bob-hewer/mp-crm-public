"""Field-specific invalidation SQL baseline and canonical PostgreSQL consumers."""

from __future__ import annotations

import json
from collections import Counter
from decimal import Decimal
from time import thread_time
from typing import TYPE_CHECKING, cast
from unittest.mock import patch

import pytest

from mp_crm.calculations.engine import CalculationEngine
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.relation_request import RelationAddress, RelationRequest
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.orm.calculations import runtime as calculation_runtime
from mp_crm.orm.calculations.data_source import CalculationDataSource
from mp_crm.records.reader import RecordReader
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.models import RecordReference
from tests.test_calculation_read_path_postgres import CalculationProbe, seed_project
from tests.test_calculations_metadata import relation_documents, scalar_document
from tests.test_calculations_postgres import apply_test_definitions, set_test_project
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Mapping
    from uuid import UUID

    from sqlalchemy.ext.asyncio import AsyncSession

    from mp_crm.calculations.catalogue import CalculationCatalogue
    from mp_crm.calculations.interpreter import Budget
    from mp_crm.calculations.paths import PathStep
    from mp_crm.core.presentation.live_updates import RecordScopes
    from mp_crm.records.models import RecordResult, ScalarValue
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


class InvalidationProbe(CalculationProbe):
    def __init__(self, harness: IdentityHarness) -> None:
        super().__init__(harness)
        self.computed_requests: Counter[tuple[str, str, str]] = Counter()
        self.ancestor_calls = 0
        self.invalidation_thread_cpu_ms = 0.0

    async def run[T](self, name: str, operation: Callable[[], Awaitable[T]]) -> T:
        original_value = CalculationEngine.value
        original_ancestors = CalculationDataSource.ancestors
        original_invalidate = calculation_runtime.invalidated_records
        computed: Counter[tuple[str, str, str]] = Counter()
        ancestors: Counter[tuple[str, tuple[tuple[str, str, str], ...]]] = Counter()

        async def invalidate(
            source: CalculationDataSource,
            catalogue: CalculationCatalogue,
            changed: frozenset[RecordReference],
            budget: Budget,
            *,
            changed_fields: Mapping[RecordReference, frozenset[str]] | None = None,
        ) -> dict[RecordReference, frozenset[str] | None]:
            started = thread_time()
            try:
                return await original_invalidate(
                    source, catalogue, changed, budget, changed_fields=changed_fields
                )
            finally:
                self.invalidation_thread_cpu_ms += (thread_time() - started) * 1000

        async def value(
            engine: CalculationEngine, reference: RecordReference, field: str
        ) -> ScalarValue:
            if engine.catalogue.field(reference.object_key, field).computed:
                computed[(self.phase, reference.object_key, field)] += 1
            return await original_value(engine, reference, field)

        async def reverse(
            source: CalculationDataSource,
            reference: RecordReference,
            steps: tuple[PathStep, ...],
            budget: Budget,
        ) -> tuple[RecordReference, ...]:
            path = tuple(
                (step.object_key, step.field_key, step.target_key) for step in steps
            )
            ancestors[(reference.object_key, path)] += 1
            return await original_ancestors(source, reference, steps, budget)

        with (
            patch.object(CalculationEngine, "value", value),
            patch.object(CalculationDataSource, "ancestors", reverse),
            patch.object(calculation_runtime, "invalidated_records", invalidate),
        ):
            result = await super().run(name, operation)
        self.computed_requests = computed
        self.ancestor_calls = sum(ancestors.values())
        print(  # noqa: T201 - before/after calculation invalidation diagnostics
            json.dumps(
                {
                    "case": name,
                    "computedValueRequests": {
                        "/".join(address): count for address, count in computed.items()
                    },
                    "ancestorCalls": sum(ancestors.values()),
                    "invalidationThreadCpuMs": round(
                        self.invalidation_thread_cpu_ms, 4
                    ),
                    "uniqueAncestorRoutes": len(ancestors),
                    "repeatedAncestorRoutes": sorted(
                        count for count in ancestors.values() if count > 1
                    ),
                }
            )
        )
        return result


def scalar_with_independent_outputs() -> dict[str, object]:
    document = scalar_document({"enabled": True, "expression": "quantity * price"})
    fields = cast("dict[str, object]", document["fields"])
    fields["virtualTotal"] = {
        "type": "decimal",
        "storage": "virtual",
        "formula": {"enabled": True, "expression": "total + 1"},
    }
    fields["doublePrice"] = {
        "type": "decimal",
        "formula": {"enabled": True, "expression": "price * 2"},
    }
    return document


@pytest.mark.parametrize("unrelated_objects", [0, 8])
@pytest.mark.parametrize("field", ["name", "quantity"])
def test_scalar_invalidation_baseline(field: str, unrelated_objects: int) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        documents = [scalar_with_independent_outputs()]
        for index in range(unrelated_objects):
            unrelated = scalar_document(
                {"enabled": True, "expression": "quantity * price"}
            )
            unrelated["key"] = f"UnrelatedCalculation{index}"
            documents.append(unrelated)
        await apply_test_definitions(harness, documents)
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(
            "CalcScalar", {"name": "A", "quantity": 2, "price": "2.50"}
        )
        probe = InvalidationProbe(harness)
        shown = await probe.run(
            f"scalar/{field}/unrelatedObjects{unrelated_objects}",
            lambda: writer.update(
                "CalcScalar",
                row.id,
                row.version,
                {field: "B" if field == "name" else 3},
            ),
        )
        expected = Decimal("5.00") if field == "name" else Decimal("7.50")
        assert shown.values["total"] == expected
        assert shown.values["virtualTotal"] == expected + 1
        assert shown.values["doublePrice"] == Decimal("5.00")
        assert shown.version == row.version + 1
        materialized = {
            key
            for (phase, _, key), count in probe.computed_requests.items()
            if phase == "invalidation/materialization" and count
        }
        assert materialized == (set() if field == "name" else {"total", "virtualTotal"})
        assert probe.ancestor_calls == 0

    run_identity_scenario(scenario)


@pytest.mark.parametrize("field", ["note", "amount", "status"])
def test_related_field_invalidation_baseline(field: str) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        project = await seed_project(harness, 1)
        documents = relation_documents()
        cast("dict[str, object]", documents[1]["fields"])["note"] = {
            "type": "short_text"
        }
        await apply_test_definitions(harness, documents)
        writer, reader = (
            await harness.container.get(RecordWriter),
            await harness.container.get(RecordReader),
        )
        [child] = await reader.list("CalcItem", 100, 0)
        probe = InvalidationProbe(harness)
        native = {"note": "Changed", "amount": "5.00", "status": "open"}[field]
        shown = await probe.run(
            f"related/{field}",
            lambda: writer.update("CalcItem", child.id, child.version, {field: native}),
        )
        current = await reader.get("CalcProject", project.id)
        assert shown.version == child.version + 1
        assert current.values["total"] == (
            Decimal("5.00") if field == "amount" else Decimal("2.50")
        )
        assert current.values["paidTotal"] == (
            Decimal(0) if field == "status" else current.values["total"]
        )
        assert current.values["count"] == 1
        materialized = {
            key
            for (phase, _, key), count in probe.computed_requests.items()
            if phase == "invalidation/materialization" and count
        }
        assert (
            materialized
            == {
                "note": set(),
                "amount": {"total", "paidTotal"},
                "status": {"paidTotal"},
            }[field]
        )
        assert probe.ancestor_calls == (0 if field == "note" else 1)

    run_identity_scenario(scenario)


def cascading_documents() -> list[dict[str, object]]:
    documents = relation_documents()
    project = cast("dict[str, object]", documents[0]["fields"])
    project["doubleTotal"] = {
        "type": "decimal",
        "formula": {"enabled": True, "expression": "total * 2"},
    }
    item = cast("dict[str, object]", documents[1]["fields"])
    item["quantity"] = {"type": "integer"}
    item["unitPrice"] = {"type": "currency", "config": {"currency": "RUB"}}
    item["amount"] = {
        "type": "currency",
        "config": {"currency": "RUB"},
        "formula": {"enabled": True, "expression": "quantity * unitPrice"},
    }
    return documents


def test_cascaded_outputs_remain_fresh_and_increment_once() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply_test_definitions(harness, cascading_documents())
        writer, reader = (
            await harness.container.get(RecordWriter),
            await harness.container.get(RecordReader),
        )
        project = await writer.create("CalcProject", {"name": "P"})
        child = await writer.create(
            "CalcItem",
            {"name": "Child", "quantity": 2, "unitPrice": "2.50", "status": "paid"},
        )
        child = await set_test_project(harness, admin.id, child, project)
        previous = await reader.get("CalcProject", project.id)
        probe = InvalidationProbe(harness)
        changed = await probe.run(
            "cascade/quantity",
            lambda: writer.update("CalcItem", child.id, child.version, {"quantity": 3}),
        )
        shown = await reader.get("CalcProject", project.id)
        assert changed.values["amount"] == Decimal("7.50")
        assert changed.version == child.version + 1
        assert shown.values["total"] == Decimal("7.50")
        assert shown.values["doubleTotal"] == Decimal(15)
        assert shown.version == previous.version + 1

    run_identity_scenario(scenario)


def test_relation_and_lifecycle_controls() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        documents = cascading_documents()
        fields = cast("dict[str, object]", documents[0]["fields"])
        fields["independent"] = {
            "type": "integer",
            "formula": {"enabled": True, "expression": "2 + 2"},
        }
        await apply_test_definitions(harness, documents)
        writer, reader = (
            await harness.container.get(RecordWriter),
            await harness.container.get(RecordReader),
        )
        first = await writer.create("CalcProject", {"name": "A"})
        second = await writer.create("CalcProject", {"name": "B"})
        child = await writer.create(
            "CalcItem",
            {"name": "Child", "quantity": 2, "unitPrice": "2.50", "status": "paid"},
        )
        child = await set_test_project(harness, admin.id, child, first)
        reparent = InvalidationProbe(harness)
        child = await reparent.run(
            "relation/reparent",
            lambda: set_test_project(harness, admin.id, child, second),
        )
        assert not reparent.computed_requests[
            ("invalidation/materialization", "CalcProject", "independent")
        ]
        assert (await reader.get("CalcProject", first.id)).values["total"] == 0
        assert (await reader.get("CalcProject", second.id)).values[
            "doubleTotal"
        ] == Decimal(10)
        archive = InvalidationProbe(harness)
        deleted = await archive.run(
            "lifecycle/archive",
            lambda: writer.archive("CalcItem", child.id, child.version),
        )
        assert (await reader.get("CalcProject", second.id)).values["total"] == 0
        restore = InvalidationProbe(harness)
        await restore.run(
            "lifecycle/restore",
            lambda: writer.restore("CalcItem", child.id, deleted.version),
        )
        assert (await reader.get("CalcProject", second.id)).values[
            "doubleTotal"
        ] == Decimal(10)

    run_identity_scenario(scenario)


@pytest.mark.parametrize("child_count", [1, 10])
def test_related_lookup_fanout(child_count: int) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        project = await seed_project(harness, child_count)
        writer, reader = (
            await harness.container.get(RecordWriter),
            await harness.container.get(RecordReader),
        )
        project = await reader.get("CalcProject", project.id)
        probe = InvalidationProbe(harness)
        shown = await probe.run(
            f"fanout/projectName/{child_count}",
            lambda: writer.update(
                "CalcProject", project.id, project.version, {"name": "Changed"}
            ),
        )
        children = await reader.list("CalcItem", 100, 0)
        assert shown.values["total"] == Decimal("2.50") * child_count
        assert len(children) == child_count
        assert all(child.values["projectName"] == "Changed" for child in children)
        assert shown.version == project.version + 1
        assert (
            probe.computed_requests[
                ("invalidation/materialization", "CalcItem", "projectName")
            ]
            == child_count
        )
        assert not any(
            phase == "invalidation/materialization" and object_key == "CalcProject"
            for phase, object_key, _ in probe.computed_requests
        )
        assert probe.ancestor_calls == 1

    run_identity_scenario(scenario)


def test_computed_filter_dependency_cascades() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        documents = cascading_documents()
        cast("dict[str, object]", documents[1]["fields"])["eligible"] = {
            "type": "boolean",
            "formula": {"enabled": True, "expression": "quantity > 2"},
        }
        cast("dict[str, object]", documents[0]["fields"])["qualifiedTotal"] = {
            "type": "rollup",
            "config": {
                "calculation": {
                    "path": "items.amount",
                    "aggregate": "sum",
                    "filter": "eligible == true",
                }
            },
        }
        await apply_test_definitions(harness, documents)
        writer, reader = (
            await harness.container.get(RecordWriter),
            await harness.container.get(RecordReader),
        )
        project = await writer.create("CalcProject", {"name": "P"})
        child = await writer.create(
            "CalcItem",
            {"name": "Child", "quantity": 2, "unitPrice": "2.50", "status": "paid"},
        )
        child = await set_test_project(harness, admin.id, child, project)
        before = await reader.get("CalcProject", project.id)
        assert before.values["qualifiedTotal"] == 0
        probe = InvalidationProbe(harness)
        changed = await probe.run(
            "cascade/computedFilter",
            lambda: writer.update("CalcItem", child.id, child.version, {"quantity": 3}),
        )
        shown = await reader.get("CalcProject", project.id)
        assert changed.values["eligible"] is True
        assert shown.values["qualifiedTotal"] == Decimal("7.50")
        assert shown.version == before.version + 1

    run_identity_scenario(scenario)


def test_normalized_unchanged_patch_and_forced_version_do_not_invalidate() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await apply_test_definitions(harness, [scalar_with_independent_outputs()])
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(
            "CalcScalar", {"name": "A", "quantity": 2, "price": "2.50"}
        )
        mixed = InvalidationProbe(harness)
        changed = await mixed.run(
            "normalized/mixed",
            lambda: writer.update(
                "CalcScalar", row.id, row.version, {"name": "B", "price": "2.5"}
            ),
        )
        forced = InvalidationProbe(harness)
        bumped = await forced.run(
            "normalized/forcedVersion",
            lambda: writer.update(
                "CalcScalar",
                row.id,
                changed.version,
                {"price": "2.5"},
                force_version_bump=True,
            ),
        )
        noop = InvalidationProbe(harness)
        unchanged = await noop.run(
            "normalized/noop",
            lambda: writer.update(
                "CalcScalar", row.id, bumped.version, {"price": "2.5"}
            ),
        )
        assert changed.version == row.version + 1
        assert bumped.version == changed.version + 1
        assert unchanged == bumped
        for probe in (mixed, forced, noop):
            assert probe.phase_records["invalidation/materialization"] == 0
            assert probe.phase_formulas["invalidation/materialization"] == 0
        assert unchanged.values["total"] == Decimal(5)
        assert unchanged.values["virtualTotal"] == Decimal(6)

    run_identity_scenario(scenario)


def test_virtual_notifications_include_only_affected_records() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        project = await seed_project(harness, 1)
        documents = relation_documents()
        cast("dict[str, object]", documents[1]["fields"])["note"] = {
            "type": "short_text"
        }
        await apply_test_definitions(harness, documents)
        writer, reader = (
            await harness.container.get(RecordWriter),
            await harness.container.get(RecordReader),
        )
        [child] = await reader.list("CalcItem", 100, 0)
        captured: list[RecordScopes] = []
        original = calculation_runtime.notify_records

        async def notify(
            session: AsyncSession,
            records: RecordScopes,
            *,
            relations: RecordScopes | None = None,
        ) -> None:
            assert relations == {}
            captured.append(records)
            await original(session, records, relations=relations)

        with patch.object(calculation_runtime, "notify_records", notify):
            child = await writer.update(
                "CalcItem", child.id, child.version, {"note": "Changed"}
            )
            assert captured.pop() == {}
            await writer.update("CalcItem", child.id, child.version, {"status": "open"})
            assert captured.pop() == {"CalcProject": [str(project.id)]}
            project = await reader.get("CalcProject", project.id)
            await writer.update(
                "CalcProject", project.id, project.version, {"name": "Changed"}
            )
            assert captured.pop() == {"CalcItem": [str(child.id)]}

    run_identity_scenario(scenario)


def two_hop_documents() -> list[dict[str, object]]:
    documents = relation_documents()
    cast("dict[str, object]", documents[0]["fields"])["categoryNames"] = {
        "type": "lookup",
        "config": {"calculation": {"path": "items.category.name"}},
    }
    cast("dict[str, object]", documents[0]["fields"])["qualifiedTotal"] = {
        "type": "rollup",
        "config": {
            "calculation": {
                "path": "items.amount",
                "aggregate": "sum",
                "filter": [
                    {"field": "category.approved", "op": "eq", "value": True},
                    {
                        "field": "amount",
                        "op": "gte",
                        "value": {"$field": "category.threshold"},
                    },
                ],
            }
        },
    }
    item = cast("dict[str, object]", documents[1]["fields"])
    item["category"] = {"type": "relation"}
    item["categoryName"] = {
        "type": "lookup",
        "storage": "virtual",
        "config": {"calculation": {"path": "category.name"}},
    }
    cast("dict[str, object]", documents[1]["relations"])["category"] = {
        "kind": "many_to_one",
        "sourceField": "category",
        "target": "CalcCategory",
    }
    documents.append(
        {
            "formatVersion": 2,
            "key": "CalcCategory",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text", "required": True},
                "approved": {"type": "boolean"},
                "threshold": {"type": "currency", "config": {"currency": "RUB"}},
            },
        }
    )
    return documents


async def set_test_category(
    harness: IdentityHarness, admin: UUID, item: RecordResult, category: RecordResult
) -> RecordResult:
    current = await (await harness.container.get(RecordReader)).get("CalcItem", item.id)
    authorization = await harness.container.get(RecordAuthorization)
    uow = await harness.container.get(IUnitOfWork)

    async def revision() -> str:
        return (await authorization.resolve(admin, "CalcItem")).model_revision

    model_revision = await uow.execute(revision)
    service = await harness.container.get(AuthorizedRelations)
    result = await service.mutate(
        admin,
        RelationRequest(
            RelationAddress(
                "CalcItem",
                "category",
                RecordReference("CalcItem", item.id),
                reverse=False,
            ),
            current.version,
            model_revision,
            "set",
            RecordReference("CalcCategory", category.id),
        ),
    )
    return result.anchor


@pytest.mark.parametrize("field", ["name", "approved", "threshold"])
def test_two_hop_path_condition_and_operand_dependencies(field: str) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply_test_definitions(harness, two_hop_documents())
        writer, reader = (
            await harness.container.get(RecordWriter),
            await harness.container.get(RecordReader),
        )
        category = await writer.create(
            "CalcCategory", {"name": "Original", "approved": True, "threshold": "2.50"}
        )
        project = await writer.create("CalcProject", {"name": "P"})
        child = await writer.create(
            "CalcItem", {"name": "Child", "amount": "5.00", "status": "paid"}
        )
        child = await set_test_project(harness, admin.id, child, project)
        await set_test_category(harness, admin.id, child, category)
        before = await reader.get("CalcProject", project.id)
        assert before.values["qualifiedTotal"] == Decimal(5)
        probe = InvalidationProbe(harness)
        await probe.run(
            f"twoHop/{field}",
            lambda: writer.update(
                "CalcCategory",
                category.id,
                category.version,
                {
                    field: {"name": "Changed", "approved": False, "threshold": "7.50"}[
                        field
                    ]
                },
            ),
        )
        shown = await reader.get("CalcProject", project.id)
        current = await reader.get("CalcItem", child.id)
        assert shown.version == before.version + 1
        assert shown.values["qualifiedTotal"] == (Decimal(5) if field == "name" else 0)
        assert shown.values["categoryNames"] == (
            "Changed" if field == "name" else "Original",
        )
        assert current.values["categoryName"] == (
            "Changed" if field == "name" else "Original"
        )
        assert not probe.computed_requests[
            ("invalidation/materialization", "CalcProject", "count")
        ]

    run_identity_scenario(scenario)
