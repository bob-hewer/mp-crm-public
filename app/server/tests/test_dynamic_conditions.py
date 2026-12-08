"""The same typed condition contract serves queries, snapshots and rollups."""

from datetime import UTC, datetime
from uuid import uuid4

import pytest

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.calculations.errors import CalculationError
from mp_crm.calculations.legacy_conditions import legacy_conditions
from mp_crm.orm.dynamic_filter_compiler import dynamic_predicate
from mp_crm.records.condition_types import ConditionType, create_condition_types
from mp_crm.records.definitions import parse_definition
from mp_crm.records.dynamic_values import dynamic_operand
from mp_crm.records.errors import ValueValidationError
from mp_crm.records.filter_matcher import ConditionContext, matches_filters
from mp_crm.records.filters import DynamicFilter, parse_filters
from mp_crm.records.models import ObjectDefinition
from mp_crm.records.selection import DynamicValueScope, RecordSelection
from mp_crm.records.storage import record_table
from tests.test_calculations_metadata import relation_documents


def definition() -> ObjectDefinition:
    return parse_definition(
        {
            "formatVersion": 2,
            "key": "Conditions",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text"},
                "amount": {"type": "integer"},
                "other": {"type": "integer"},
                "labels": {"type": "string_array"},
                "end": {"type": "datetime"},
                "active": {"type": "boolean"},
            },
        }
    )


def test_extension_type_compatibility_is_directional() -> None:
    registry = create_condition_types()
    registry.register(
        "percentage", ConditionType("number", frozenset({"number"}), ordered=True)
    )
    assert registry.compatible("percentage", "integer")
    assert registry.compatible("short_text", "percentage")
    assert not registry.compatible("percentage", "short_text")
    assert registry.compatible("short_text", "string_array", collection=True)


def test_snapshot_comparisons_use_record_sources_and_explicit_clock() -> None:
    model = definition()
    filters = parse_filters(
        [
            {"field": "amount", "op": "gt", "value": {"$field": "other"}},
            {"field": "end", "op": "lt", "value": {"$context": "current_datetime"}},
        ],
        model,
    )
    values = {"amount": 4, "other": 3, "end": "2026-09-28T10:00:00Z"}
    assert not matches_filters(
        filters,
        values,
        model,
        ConditionContext(now=datetime(2026, 9, 28, 10, tzinfo=UTC)),
    )
    assert matches_filters(
        filters,
        values,
        model,
        ConditionContext(now=datetime(2026, 9, 28, 10, 0, 1, tzinfo=UTC)),
    )


def test_query_filters_reject_linked_left_operands() -> None:
    model = definition()
    predicate = {"field": "amount", "op": "gt", "value": 3}
    ordinary = parse_filters([predicate], model)
    assert not matches_filters(ordinary, {"amount": 2}, model)
    assert matches_filters(ordinary, {"amount": 4}, model)

    # Ignoring the expression would silently change (2 + 10) > 3 to 2 > 3.
    linked = {
        **predicate,
        "left": {"$expr": {"source": "currentRecord.values.amount + 10", "version": 2}},
    }
    for filters in ([linked], [{"logic": "and", "filters": [linked]}]):
        with pytest.raises(ValueValidationError):
            parse_filters(filters, model)


def test_collection_sources_require_membership_and_reject_incompatible_types() -> None:
    model = definition()
    filters = parse_filters(
        [{"field": "name", "op": "in", "value": {"$field": "labels"}}], model
    )
    assert matches_filters(filters, {"name": "paid", "labels": ["paid", "open"]}, model)
    for field, operator, operand in (
        ("amount", "eq", {"$field": "name"}),
        ("name", "eq", {"$field": "labels"}),
        ("end", "in", {"$context": "current_datetime"}),
    ):
        with pytest.raises(ValueValidationError):
            parse_filters([{"field": field, "op": operator, "value": operand}], model)
    with pytest.raises(ValueValidationError):
        dynamic_operand({"$field": "contact.company.name"})


def test_current_user_uses_projected_relation_and_requires_actor() -> None:
    actor = uuid4()
    model = parse_definition(relation_documents(owner=True)[1])
    owner = [{"objectKey": "User", "recordId": str(actor)}]
    operand = {"$context": "current_user"}
    for op, expected in (("eq", True), ("ne", False)):
        condition = parse_filters(
            [{"field": "owner", "op": op, "value": operand}], model
        )
        assert (
            matches_filters(
                condition,
                {},
                model,
                ConditionContext(actor_id=actor, relation_values={"owner": owner}),
            )
            is expected
        )
        assert not matches_filters(
            condition, {}, model, ConditionContext(relation_values={"owner": owner})
        )


@pytest.mark.parametrize(
    ("operator", "left", "source", "matched"),
    [
        ("in", "open", ("open", None), True),
        ("in", "open", ("closed", None), False),
        ("not_in", "open", ("open", None), False),
        ("not_in", "open", ("closed", None), False),
        ("not_in", "open", ("closed",), True),
        ("not_in", "open", (), True),
        ("not_in", None, (), True),
    ],
)
def test_snapshot_membership_matches_sql_null_semantics(
    operator: str, left: str | None, source: tuple[str | None, ...], *, matched: bool
) -> None:
    model = definition()
    filters = parse_filters(
        [{"field": "name", "op": operator, "value": {"$field": "labels"}}], model
    )
    assert (
        matches_filters(
            filters, {"name": left}, model, ConditionContext(sources={"labels": source})
        )
        is matched
    )


def test_sql_accepts_repeated_authorized_source_but_rejects_distinct_scopes() -> None:
    model = definition()
    conditions = parse_filters(
        [{"field": "amount", "op": "gt", "value": {"$field": "other"}}], model
    )
    condition = conditions[0]
    assert isinstance(condition, DynamicFilter)
    scope = DynamicValueScope("other", model, "other")
    table = record_table(model)
    dynamic_predicate(condition, table, RecordSelection(dynamic_values=(scope, scope)))
    different = DynamicValueScope("other", definition(), "other")
    with pytest.raises(ValueValidationError, match="not authorized"):
        dynamic_predicate(
            condition, table, RecordSelection(dynamic_values=(scope, different))
        )


def test_legacy_rollup_is_compiled_as_common_conditions_preserving_or() -> None:
    documents = relation_documents()
    catalogue = CalculationCatalogue(
        [parse_definition(document) for document in documents]
    )
    node = catalogue.nodes[("CalcProject", "paidTotal")]
    assert node.filters
    assert node.filter_definition is not None
    assert matches_filters(node.filters, {"status": "paid"}, node.filter_definition)
    assert not matches_filters(node.filters, {"status": "open"}, node.filter_definition)
    group = legacy_conditions('status == "paid" || amount >= 1.00000000000000000001')
    assert group == (
        {
            "logic": "or",
            "filters": [
                {"field": "status", "op": "eq", "value": "paid"},
                {"field": "amount", "op": "gte", "value": "1.00000000000000000001"},
            ],
        },
    )


@pytest.mark.parametrize(
    ("source", "matched"),
    [('startsWith(name, "Pay")', True), ('!endsWith(name, "ment")', False)],
)
def test_legacy_text_filters_keep_their_meaning(source: str, *, matched: bool) -> None:
    model = definition()
    parsed = parse_filters(list(legacy_conditions(source)), model)
    assert matches_filters(parsed, {"name": "Payment"}, model) is matched


def test_clock_rollups_require_virtual_storage_and_mark_dependents() -> None:
    documents = relation_documents()
    project, item = documents
    assert isinstance(item["fields"], dict)
    item["fields"]["end"] = {"type": "datetime"}
    assert isinstance(project["fields"], dict)
    project["fields"]["paidTotal"] = {
        "type": "rollup",
        "storage": "virtual",
        "config": {
            "calculation": {
                "path": "items.amount",
                "aggregate": "sum",
                "filter": [
                    {
                        "field": "end",
                        "op": "lt",
                        "value": {"$context": "current_datetime"},
                    }
                ],
            }
        },
    }
    catalogue = CalculationCatalogue(
        [parse_definition(document) for document in documents]
    )
    assert catalogue.objects["CalcProject"].field("paidTotal").clock_dependent
    project["fields"]["paidTotal"]["storage"] = "column"
    with pytest.raises(CalculationError, match="virtual storage"):
        CalculationCatalogue([parse_definition(document) for document in documents])


@pytest.mark.parametrize("op", ["in", "not_in"])
def test_rollup_single_expression_reference_to_many_is_a_membership_operand(
    op: str,
) -> None:
    project, item = relation_documents()
    assert isinstance(item["fields"], dict)
    assert isinstance(item["relations"], dict)
    item["fields"]["categories"] = {"type": "relation_many"}
    item["relations"]["categories"] = {
        "kind": "many_to_many",
        "sourceField": "categories",
        "target": "Category",
    }
    category = {
        "formatVersion": 2,
        "key": "Category",
        "titleField": "name",
        "fields": {"name": {"type": "short_text"}},
    }
    assert isinstance(project["fields"], dict)
    project["fields"]["paidTotal"] = {
        "type": "rollup",
        "storage": "virtual",
        "config": {
            "calculation": {
                "path": "items.amount",
                "aggregate": "sum",
                "filter": [
                    {
                        "field": "name",
                        "op": op,
                        "value": {
                            "$expr": 'ref("currentRecord.values.categories.name")'
                        },
                    }
                ],
            }
        },
    }
    catalogue = CalculationCatalogue(
        [parse_definition(d) for d in (project, item, category)]
    )
    node = catalogue.nodes[("CalcProject", "paidTotal")]
    assert node.filter_definition is not None
    assert matches_filters(
        node.filters,
        {"name": "Pop"},
        node.filter_definition,
        ConditionContext(sources={"categories.name": ("Jazz", "Pop")}),
    ) is (op == "in")


def test_rollup_related_collection_sources_use_the_common_membership_matcher() -> None:
    documents = relation_documents()
    project, _item = documents
    assert isinstance(project["fields"], dict)
    project["fields"]["allowed"] = {"type": "string_array"}
    project["fields"]["paidTotal"] = {
        "type": "rollup",
        "storage": "virtual",
        "config": {
            "calculation": {
                "path": "items.amount",
                "aggregate": "sum",
                "filter": [
                    {
                        "field": "name",
                        "op": "in",
                        "value": {"$field": "project.allowed"},
                    }
                ],
            }
        },
    }
    catalogue = CalculationCatalogue(
        [parse_definition(document) for document in documents]
    )
    node = catalogue.nodes[("CalcProject", "paidTotal")]
    assert node.filter_definition is not None
    assert matches_filters(
        node.filters,
        {"name": "paid"},
        node.filter_definition,
        ConditionContext(sources={"project.allowed": ("paid", "open")}),
    )
    assert not matches_filters(
        node.filters,
        {"name": "rejected"},
        node.filter_definition,
        ConditionContext(sources={"project.allowed": ("paid", "open")}),
    )


def test_filter_expression_shared_snapshot_contract() -> None:
    model = definition()
    predicate = {
        "field": "amount",
        "op": "eq",
        "value": {"$expr": 'ref("currentRecord.values.other") * 2 + 1'},
    }
    filters = parse_filters([predicate], model)
    assert matches_filters(filters, {"amount": 7, "other": 3}, model)
    assert not matches_filters(filters, {"amount": 4, "other": 3}, model)
    for invalid in (
        'ref("trigger.recordId")',
        'ref("currentRecord.values.a.b.c")',
        'lower(ref("currentRecord.values.other"))',
    ):
        with pytest.raises(ValueValidationError):
            parse_filters([{**predicate, "value": {"$expr": invalid}}], model)


@pytest.mark.parametrize(
    ("field", "source", "values"),
    [
        ("amount", "currentRecord.values.other + 1", {"amount": 1}),
        ("name", 'concat("prefix", null)', {"name": "prefix"}),
        ("name", 'null . "suffix"', {"name": "suffix"}),
    ],
)
def test_versioned_condition_snapshot_preserves_the_legacy_contract(
    field: str, source: str, values: dict[str, object]
) -> None:
    model = definition()
    legacy = {"field": field, "op": "eq", "value": {"$expr": source}}
    strict = {
        **legacy,
        "value": {"$expr": {"source": "{{ " + source + " }}", "version": 2}},
    }
    assert not matches_filters(parse_filters([legacy], model), values, model)
    assert matches_filters(parse_filters([strict], model), values, model)


@pytest.mark.parametrize("source", ["2 / 3", "2 % 0", 'number("1")', "1.5 + 2"])
def test_versioned_condition_rejects_unverified_sql_operations(source: str) -> None:
    with pytest.raises(ValueValidationError):
        parse_filters(
            [
                {
                    "field": "amount",
                    "op": "eq",
                    "value": {"$expr": {"source": source, "version": 2}},
                }
            ],
            definition(),
        )


@pytest.mark.parametrize(
    ("stamp", "matches"),
    [
        ("2026-12-31T20:59:59Z", False),
        ("2026-12-31T21:00:00Z", True),
        ("2027-12-31T21:00:00Z", False),
    ],
)
def test_current_year_uses_local_calendar_bounds(stamp: str, *, matches: bool) -> None:
    model = definition()
    value = {"$context": "current_year", "timeZone": "Europe/Moscow"}
    ctx = ConditionContext(now=datetime(2026, 12, 31, 22, tzinfo=UTC))
    conditions = parse_filters([{"field": "end", "op": "eq", "value": value}], model)
    assert matches_filters(conditions, {"end": stamp}, model, ctx) is matches
