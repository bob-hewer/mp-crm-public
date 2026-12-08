"Deferred metadata/engine coverage: inferred native values, cycles and dependencies."

from __future__ import annotations

import asyncio
import json
from dataclasses import replace
from datetime import UTC, datetime
from decimal import Decimal
from fractions import Fraction
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest
from sqlalchemy.dialects.postgresql import dialect
from sqlalchemy.schema import CreateTable

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.calculations.engine import (
    MAX_RECORDS,
    CalculationEngine,
    Witness,
    aggregate_value,
)
from mp_crm.calculations.errors import CalculationError, CalculationLimitError
from mp_crm.calculations.interpreter import Budget
from mp_crm.calculations.value_codec import output
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.models import Permission
from mp_crm.fields.json_schema import field_schema
from mp_crm.orm.relations.tables import relation_table
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError, ValueValidationError
from mp_crm.records.filters import parse_filters
from mp_crm.records.models import RecordResult
from mp_crm.relations.graph import RelationGraph
from mp_crm.relations.models import RecordReference
from tests.workspace_access_support import crm_policy

if TYPE_CHECKING:
    from mp_crm.calculations.paths import PathStep
    from mp_crm.records.models import ScalarValue


def scalar_document(formula: object | None = None) -> dict[str, object]:
    total: dict[str, object] = {
        "type": "decimal",
        "config": {"precision": 2},
        "editability": "api_only",
    }
    if formula is not None:
        total["formula"] = formula
    return {
        "formatVersion": 2,
        "key": "CalcScalar",
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text", "required": True},
            "quantity": {"type": "integer"},
            "price": {"type": "currency", "config": {"currency": "RUB"}},
            "total": total,
        },
    }


def test_versioned_formula_finds_clock_calls_in_the_checked_program() -> None:
    document = scalar_document()
    fields = cast("dict[str, object]", document["fields"])
    fields.update(
        {
            "enteredAt": {"type": "datetime"},
            "stageDuration": {
                "type": "duration",
                "storage": "virtual",
                "formula": {
                    "enabled": True,
                    "expression": {
                        "source": "{{ elapsedSeconds(enteredAt) }}",
                        "version": 2,
                    },
                },
            },
            "caption": {
                "type": "short_text",
                "formula": {
                    "enabled": True,
                    "expression": {"source": '"elapsedSeconds"', "version": 2},
                },
            },
        }
    )
    definition = parse_definition(document)
    catalogue = CalculationCatalogue((definition,))
    duration = catalogue.field(definition.key, "stageDuration")
    assert duration.virtual
    assert duration.clock_dependent
    assert duration.dependencies == ((definition.key, "enteredAt"),)
    assert not catalogue.field(definition.key, "caption").clock_dependent

    cast("dict[str, object]", fields["stageDuration"])["storage"] = "column"
    invalid = parse_definition(document)
    with pytest.raises(CalculationError, match="virtual"):
        CalculationCatalogue((invalid,)).field(invalid.key, "stageDuration")


def relation_documents(*, owner: bool = False) -> list[dict[str, object]]:
    project: dict[str, object] = {
        "formatVersion": 2,
        "key": "CalcProject",
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text", "required": True},
            "items": {"type": "relation_many"},
            "total": {
                "type": "rollup",
                "config": {"calculation": {"path": "items.amount", "aggregate": "sum"}},
            },
            "paidTotal": {
                "type": "rollup",
                "storage": "virtual",
                "config": {
                    "calculation": {
                        "path": "items.amount",
                        "aggregate": "sum",
                        "filter": 'status == "paid"',
                    }
                },
            },
            "names": {
                "type": "lookup",
                "config": {"calculation": {"path": "items.name"}},
            },
            "count": {
                "type": "rollup",
                "config": {"calculation": {"path": "items", "aggregate": "count"}},
            },
        },
    }
    fields: dict[str, object] = {
        "name": {"type": "short_text", "required": True},
        "amount": {"type": "currency", "config": {"currency": "RUB", "precision": 2}},
        "status": {"type": "enum", "config": {"options": ["open", "paid"]}},
        "project": {"type": "relation"},
        "projectName": {
            "type": "lookup",
            "storage": "virtual",
            "config": {"calculation": {"path": "project.name"}},
        },
    }
    relations: dict[str, object] = {
        "project": {
            "kind": "many_to_one",
            "sourceField": "project",
            "target": "CalcProject",
            "targetField": "items",
        }
    }
    item: dict[str, object] = {
        "formatVersion": 2,
        "key": "CalcItem",
        "titleField": "name",
        "fields": fields,
        "relations": relations,
    }
    if owner:
        fields["owner"] = {"type": "relation"}
        relations["owner"] = {
            "kind": "many_to_one",
            "sourceField": "owner",
            "target": "User",
        }
        item["access"] = {"ownerField": "owner"}
    return [project, item]


@pytest.mark.parametrize("op", ["count", "count_distinct", "sum", "avg", "min", "max"])
def test_rollup_capabilities_for_all_terminal_field_types(op: str) -> None:
    documents = relation_documents()
    project = cast("dict[str, object]", documents[0]["fields"])
    item = cast("dict[str, object]", documents[1]["fields"])
    kinds = {
        "short_text",
        "long_text",
        "url",
        "enum",
        "integer",
        "decimal",
        "currency",
        "duration",
        "boolean",
        "date",
        "datetime",
        "rich_text",
        "image",
        "attachments",
        "multi_url",
        "multi_enum",
        "string_array",
        "relation",
    }
    for kind in sorted(kinds):
        key = "recordImage" if kind == "image" else "probe"
        config: dict[str, object] = (
            {"currency": "RUB"}
            if kind == "currency"
            else {"mode": "avatar"}
            if kind == "image"
            else {"options": ["a", "b"]}
            if kind in {"enum", "multi_enum"}
            else {}
        )
        if kind == "relation":
            key = "project"
        else:
            item[key] = {"type": kind, "config": config}
        project["checked"] = {
            "type": "rollup",
            "config": {"calculation": {"aggregate": op, "path": f"items.{key}"}},
        }
        definitions = [parse_definition(doc) for doc in documents]
        numeric = kind in {"integer", "decimal", "currency"}
        supports = (
            (
                op == "count_distinct"
                and kind not in {"string_array", "multi_url", "multi_enum", "relation"}
            )
            or (
                op in {"min", "max"}
                and (numeric or kind in {"duration", "date", "datetime"})
            )
            or (op in {"sum", "avg"} and numeric)
        )
        if supports:
            assert (
                CalculationCatalogue(definitions)
                .definitions[0]
                .field("checked")
                .computed
            )
        else:
            with pytest.raises(CalculationError):
                CalculationCatalogue(definitions)


def test_formula_is_an_ordinary_field_setting_with_retained_editability() -> None:
    document = scalar_document({"enabled": True, "expression": "quantity * price"})
    definition = CalculationCatalogue([parse_definition(document)]).definitions[0]
    total = definition.field("total")
    assert total.type == "decimal"
    assert total.computed
    assert total.editability == "api_only"
    assert total.effective_editability == "read_only"
    assert total.dependencies == (("CalcScalar", "price"), ("CalcScalar", "quantity"))
    assert field_schema(total)["readOnly"] is True
    disabled = scalar_document({"enabled": False, "expression": "quantity * price"})
    normal = (
        CalculationCatalogue([parse_definition(disabled)]).definitions[0].field("total")
    )
    assert not normal.computed
    assert normal.effective_editability == "api_only"


def test_derived_types_and_configuration_are_inferred_from_sources() -> None:
    catalogue = CalculationCatalogue(
        [parse_definition(doc) for doc in relation_documents()]
    )
    project = catalogue.objects["CalcProject"]
    assert project.field("total").value_type == "currency"
    assert project.field("total").result_config["currency"] == "RUB"
    assert project.field("names").value_type == "string_array"
    assert project.field("count").value_type == "integer"
    assert catalogue.objects["CalcItem"].field("projectName").value_type == "short_text"


@pytest.mark.parametrize(
    "override",
    [
        {
            "type": "decimal",
            "formula": {"enabled": True, "expression": "1"},
            "required": True,
        },
        {
            "type": "decimal",
            "formula": {"enabled": True, "expression": "1"},
            "defaultValue": "0",
        },
        {
            "type": "url",
            "formula": {"enabled": True, "expression": '"https://example.com"'},
        },
        {"type": "decimal", "storage": "virtual"},
        {
            "type": "lookup",
            "config": {
                "calculation": {"path": "parent.name"},
                "resultType": "short_text",
            },
        },
        {
            "type": "rollup",
            "config": {"calculation": {"path": "items.amount", "aggregate": []}},
        },
    ],
)
def test_invalid_calculation_metadata_is_rejected(override: dict[str, object]) -> None:
    document = {
        "formatVersion": 2,
        "key": "InvalidCalc",
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text"},
            "result": override,
        },
    }
    with pytest.raises(DefinitionError):
        parse_definition(document)


def test_cycles_and_wrong_result_types_are_rejected() -> None:
    cases = [
        {"a": {"type": "decimal", "formula": {"enabled": True, "expression": "a + 1"}}},
        {
            "a": {
                "type": "decimal",
                "formula": {"enabled": True, "expression": "b + 1"},
            },
            "b": {
                "type": "decimal",
                "formula": {"enabled": True, "expression": "a + 1"},
            },
        },
        {"a": {"type": "boolean", "formula": {"enabled": True, "expression": "1 + 2"}}},
    ]
    for fields in cases:
        document = {
            "formatVersion": 2,
            "key": "Cyclic",
            "titleField": "name",
            "fields": {"name": {"type": "short_text"}, **fields},
        }
        with pytest.raises(CalculationError):
            CalculationCatalogue([parse_definition(document)])


def test_formula_to_many_and_numeric_collection_lookup_are_rejected() -> None:
    for field in (
        {"type": "decimal", "formula": {"enabled": True, "expression": "items.amount"}},
        {"type": "lookup", "config": {"calculation": {"path": "items.amount"}}},
    ):
        documents = relation_documents()
        project = parse_definition(documents[0])
        # Build from author source, not from a Python class for the business object.
        source = json.loads(project.snapshot)
        source["fields"]["invalid"] = field
        with pytest.raises(CalculationError):
            CalculationCatalogue(
                [parse_definition(source), parse_definition(documents[1])]
            )


def test_stored_filters_allowed_but_virtual_filters_rejected() -> None:
    definition = CalculationCatalogue(
        [
            parse_definition(
                scalar_document({"enabled": True, "expression": "quantity * price"})
            )
        ]
    ).definitions[0]
    for raw in (
        [{"field": "total", "op": "eq", "value": "1"}],
        [{"field": "total", "op": "is_null"}],
    ):
        assert parse_filters(raw, definition)
        virtual = replace(
            definition,
            fields=tuple(
                replace(field, storage="virtual") if field.key == "total" else field
                for field in definition.fields
            ),
        )
        with pytest.raises(ValueValidationError):
            parse_filters(raw, virtual)


def test_decimal_output_rounds_half_away_and_integer_output_is_exact() -> None:
    decimal = (
        CalculationCatalogue(
            [
                parse_definition(
                    scalar_document({"enabled": True, "expression": "quantity * price"})
                )
            ]
        )
        .definitions[0]
        .field("total")
    )
    assert output(decimal, Fraction(-1255, 1000)) == Decimal("-1.26")
    integer = replace(decimal, type="integer", config={})
    with pytest.raises(CalculationError):
        output(integer, Fraction(3, 2))


def test_aggregate_empty_and_null_contracts() -> None:
    assert aggregate_value("sum", ()) == 0
    assert aggregate_value("count", ()) == 0
    assert aggregate_value("count_distinct", (None, "x", "x")) == 1
    for aggregate in ("avg", "min", "max"):
        assert aggregate_value(aggregate, ()) is None


class MemorySource:
    def __init__(
        self,
        records: dict[RecordReference, RecordResult],
        edges: dict[tuple[RecordReference, str], tuple[RecordReference, ...]],
    ) -> None:
        self.records = records
        self.edges = edges
        self.record_calls: list[RecordReference] = []
        self.related_calls: list[tuple[RecordReference, str]] = []
        self.batches: list[tuple[RecordReference, ...]] = []

    async def record(self, reference: RecordReference) -> RecordResult | None:
        self.record_calls.append(reference)
        return self.records.get(reference)

    async def preserved_contact_value(
        self, reference: RecordReference, field_key: str, value: object
    ) -> bool:
        _ = reference, field_key, value
        return False

    async def records_by_reference(
        self, references: tuple[RecordReference, ...]
    ) -> dict[RecordReference, RecordResult | None]:
        self.batches.append(references)
        return {reference: self.records.get(reference) for reference in references}

    async def related(
        self, reference: RecordReference, step: PathStep
    ) -> tuple[RecordReference, ...]:
        self.related_calls.append((reference, step.field_key))
        return self.edges.get((reference, step.field_key), ())

    async def related_many(
        self, references: tuple[RecordReference, ...], step: PathStep
    ) -> dict[RecordReference, tuple[RecordReference, ...]]:
        return {
            reference: await self.related(reference, step) for reference in references
        }


def _record(
    key: str, values: dict[str, ScalarValue]
) -> tuple[RecordReference, RecordResult]:
    reference = RecordReference(key, uuid4())
    now = datetime.now(UTC)
    return reference, RecordResult(key, reference.record_id, 1, now, now, None, values)


def test_engine_rollup_lookup_and_full_visibility_witnesses() -> None:
    catalogue = CalculationCatalogue(
        [parse_definition(doc) for doc in relation_documents()]
    )
    project, p = _record("CalcProject", {"name": "P"})
    first, a = _record(
        "CalcItem", {"name": "Same", "amount": Decimal("2.50"), "status": "paid"}
    )
    second, b = _record(
        "CalcItem", {"name": "Same", "amount": Decimal("7.00"), "status": "open"}
    )
    source = MemorySource(
        {project: p, first: a, second: b}, {(project, "items"): (first, second, first)}
    )

    async def scenario() -> None:
        engine = CalculationEngine(catalogue, source)
        assert await engine.value(project, "total") == Decimal("9.50")
        assert await engine.value(project, "paidTotal") == Decimal("2.50")
        assert await engine.value(project, "names") == ("Same",)
        assert await engine.value(project, "count") == len({first, second})
        used = await engine.witnesses(project, "paidTotal")
        assert Witness(second, "amount") in used
        assert Witness(second, "status") in used
        assert source.record_calls == [project]
        assert source.batches == [(first, second)]

    asyncio.run(scenario())


def test_prefetched_rows_do_not_consume_budget_or_logical_record_slots() -> None:
    catalogue = CalculationCatalogue([parse_definition(scalar_document())])
    references = tuple(
        RecordReference("CalcScalar", uuid4()) for _ in range(MAX_RECORDS + 1)
    )
    source = MemorySource({}, {})
    budget = Budget()
    original = budget.remaining

    async def scenario() -> None:
        engine = CalculationEngine(catalogue, source, budget)
        await engine.prefetch(references)
        assert budget.remaining == original
        assert source.batches == [references[:MAX_RECORDS]]
        # The first prefetched row is never visited. Missing rows still count
        # once, exactly like the previous individual-record path.
        for reference in references[1:]:
            assert await engine.record(reference) is None
        assert budget.remaining == original - MAX_RECORDS
        assert source.record_calls == [references[-1]]
        with pytest.raises(CalculationLimitError, match="1000 related records"):
            await engine.record(references[0])
        assert budget.remaining == original - MAX_RECORDS

    asyncio.run(scenario())


def test_prefetch_preserves_budget_failure_before_an_uncached_record_read() -> None:
    catalogue = CalculationCatalogue([parse_definition(scalar_document())])
    first, second = (RecordReference("CalcScalar", uuid4()) for _ in range(2))
    source = MemorySource({}, {})
    budget = Budget(remaining=1)

    async def scenario() -> None:
        engine = CalculationEngine(catalogue, source, budget)
        await engine.prefetch((first,))
        assert await engine.record(first) is None
        with pytest.raises(CalculationLimitError):
            await engine.record(second)
        assert budget.remaining == -1
        assert source.record_calls == []

    asyncio.run(scenario())


def test_batched_targets_keep_missing_archive_and_lookup_order_semantics() -> None:
    catalogue = CalculationCatalogue(
        [parse_definition(doc) for doc in relation_documents()]
    )
    project, root = _record("CalcProject", {"name": "P"})
    first, one = _record("CalcItem", {"name": "One", "amount": Decimal("2.50")})
    second, two = _record("CalcItem", {"name": "Two", "amount": Decimal("7.00")})
    archived, deleted = _record("CalcItem", {"name": "Gone", "amount": Decimal(99)})
    missing = RecordReference("CalcItem", uuid4())
    source = MemorySource(
        {
            project: root,
            first: one,
            second: two,
            archived: replace(deleted, deleted_at=datetime.now(UTC)),
        },
        {(project, "items"): (second, missing, first, archived, second)},
    )

    async def scenario() -> None:
        engine = CalculationEngine(catalogue, source)
        assert await engine.value(project, "total") == Decimal("9.50")
        names = {first: "One", second: "Two"}
        assert await engine.value(project, "names") == tuple(
            names[key] for key in sorted(names)
        )
        assert await engine.value(project, "count") == len(names)
        assert source.batches == [(second, missing, first, archived)]
        assert source.related_calls == [(project, "items")]
        witnesses = await engine.witnesses(project, "total")
        assert Witness(missing, None) not in witnesses
        assert Witness(archived, None) not in witnesses

    asyncio.run(scenario())


def test_computed_output_has_independent_acl() -> None:
    catalogue = CalculationCatalogue(
        [parse_definition(doc) for doc in relation_documents()]
    )
    policy = crm_policy(
        1,
        (
            Permission("CalcProject", "read", "all"),
            Permission("CalcItem", "read", "all"),
            Permission("CalcItem", "read", "denied", "amount"),
        ),
    )
    decision = RecordDecision(
        catalogue.objects["CalcProject"],
        policy,
        graph=RelationGraph(catalogue.definitions),
    )
    assert decision.field_readable("name")
    assert decision.field_readable("total")
    assert decision.field_readable("paidTotal")
    assert decision.field_readable("count")


def test_cross_object_calculation_cycle_is_rejected() -> None:
    documents = relation_documents()
    project = json.loads(parse_definition(documents[0]).snapshot)
    item = json.loads(parse_definition(documents[1]).snapshot)
    item["fields"]["amount"] = {
        "type": "currency",
        "formula": {"enabled": True, "expression": "project.total"},
    }
    with pytest.raises(CalculationError):
        CalculationCatalogue([parse_definition(project), parse_definition(item)])


def test_two_static_hops_are_resolved_and_third_hop_is_rejected() -> None:
    countries = {
        "formatVersion": 2,
        "key": "CalcCountry",
        "titleField": "name",
        "fields": {"name": {"type": "short_text"}},
    }
    customers = {
        "formatVersion": 2,
        "key": "CalcCustomer",
        "titleField": "name",
        "fields": {"name": {"type": "short_text"}, "country": {"type": "relation"}},
        "relations": {
            "country": {
                "kind": "many_to_one",
                "sourceField": "country",
                "target": "CalcCountry",
            }
        },
    }
    orders = {
        "formatVersion": 2,
        "key": "CalcOrder",
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text"},
            "customer": {"type": "relation"},
            "countryName": {
                "type": "short_text",
                "formula": {"enabled": True, "expression": "customer.country.name"},
            },
        },
        "relations": {
            "customer": {
                "kind": "many_to_one",
                "sourceField": "customer",
                "target": "CalcCustomer",
            }
        },
    }
    catalogue = CalculationCatalogue(
        [parse_definition(item) for item in (countries, customers, orders)]
    )
    assert ("CalcCountry", "name") in catalogue.objects["CalcOrder"].field(
        "countryName"
    ).dependencies
    bad = json.loads(parse_definition(orders).snapshot)
    bad["fields"]["countryName"]["formula"]["expression"] = (
        "customer.country.parent.name"
    )
    with pytest.raises(CalculationError):
        CalculationCatalogue(
            [parse_definition(item) for item in (countries, customers, bad)]
        )


def test_polymorphic_computation_is_rejected_instead_of_picking_a_target_type() -> None:
    target = {
        "formatVersion": 2,
        "key": "CalcTarget",
        "titleField": "name",
        "fields": {"name": {"type": "short_text"}},
    }
    source = {
        "formatVersion": 2,
        "key": "CalcParent",
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text"},
            "parent": {"type": "relation"},
            "parentName": {
                "type": "lookup",
                "config": {"calculation": {"path": "parent.name"}},
            },
        },
        "relations": {
            "parent": {
                "kind": "polymorphic_to_one",
                "sourceField": "parent",
                "allowedTargets": ["CalcTarget"],
            }
        },
    }
    with pytest.raises(CalculationError):
        CalculationCatalogue([parse_definition(target), parse_definition(source)])


def test_calculation_paths_bind_final_inferred_native_relation_tables() -> None:
    catalogue = CalculationCatalogue(
        [parse_definition(doc) for doc in relation_documents()]
    )
    paths = [
        path
        for node in catalogue.nodes.values()
        for _, path in (*node.paths, *node.filter_paths)
    ]
    paths.extend(
        node.path for node in catalogue.nodes.values() if node.path is not None
    )
    for path in paths:
        for step in path.steps:
            ddl = str(
                CreateTable(relation_table(step.relation)).compile(dialect=dialect())
            )
            assert "FOREIGN KEY" in ddl
    for definition in catalogue.relations.all():
        assert "FOREIGN KEY" in str(
            CreateTable(relation_table(definition)).compile(dialect=dialect())
        )
