"""Selection proofs are complete or unavailable, never a partial field list."""

from dataclasses import replace

import pytest

from mp_crm.calculations.specs import CalculationSpec
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.models import Permission, RecordQuery
from mp_crm.presentation.coloring import ColoringSpec, ColorRule
from mp_crm.presentation.selection_dependencies import selection_dependencies
from mp_crm.records.definitions import parse_definition
from tests.presentation_support import ENTITY, document
from tests.workspace_access_support import crm_policy


def decision(*, denied: tuple[str, ...] = ()) -> RecordDecision:
    return RecordDecision(
        parse_definition(document()),
        crm_policy(
            1,
            (
                Permission(ENTITY, "read", "all"),
                *(Permission(ENTITY, "read", "denied", key) for key in denied),
            ),
        ),
    )


def test_default_order_is_immutable_and_action_acl_drivers_remain() -> None:
    assert selection_dependencies(decision(), RecordQuery(), None) == ["group", "owner"]


def test_nested_filters_sort_search_and_coloring_union() -> None:
    current = decision()
    current = replace(
        current,
        definition=replace(
            current.definition,
            fields=tuple(
                replace(field, query_search=field.key == "secret")
                for field in current.definition.fields
            ),
        ),
    )
    query = RecordQuery(
        filters=[
            {
                "logic": "or",
                "filters": [
                    {"field": "amount", "op": "gt", "value": "1.00"},
                    {"field": "status", "op": "eq", "value": "todo"},
                ],
            }
        ],
        sort_field="start",
        search="match",
    )
    coloring = ColoringSpec(
        rules=(ColorRule("#123456", [{"field": "name", "op": "eq", "value": "color"}]),)
    )
    assert selection_dependencies(current, query, coloring) == [
        "amount",
        "group",
        "name",
        "owner",
        "secret",
        "start",
        "status",
    ]


@pytest.mark.parametrize(
    "filters",
    [
        [{"field": "start", "op": "lt", "value": {"$context": "current_datetime"}}],
        [{"field": "start", "op": "lt", "value": {"$field": "end"}}],
        [{"field": "unknown", "op": "eq", "value": "x"}],
        [{"field": "owner.name", "op": "eq", "value": "x"}],
    ],
)
def test_dynamic_unknown_and_path_filters_are_conservative(filters: object) -> None:
    assert (
        selection_dependencies(decision(), RecordQuery(filters=filters), None) is None
    )


@pytest.mark.parametrize("hidden", ["owner", "group", "amount"])
def test_hidden_acl_or_aggregate_driver_is_not_disclosed(hidden: str) -> None:
    assert (
        selection_dependencies(
            decision(denied=(hidden,)), RecordQuery(), None, ("status", "amount")
        )
        is None
    )


def test_hidden_color_rule_or_color_field_returns_unknown() -> None:
    current = decision(denied=("secret", "status"))
    rules = ColoringSpec(
        rules=(ColorRule("#123456", [{"field": "secret", "op": "eq", "value": "x"}]),)
    )
    assert selection_dependencies(current, RecordQuery(), rules) is None
    assert (
        selection_dependencies(current, RecordQuery(), ColoringSpec(field="status"))
        is None
    )


def test_computed_output_and_hidden_metadata_driver_are_conservative() -> None:
    current = decision()
    for replacement in (
        replace(
            current.definition.field("name"),
            calculation=CalculationSpec("formula", expression="'constant'"),
        ),
        replace(current.definition.field("name"), clock_dependent=True),
        replace(current.definition.field("owner"), hidden=True),
    ):
        updated = replace(
            current,
            definition=replace(
                current.definition,
                fields=tuple(
                    replacement if field.key == replacement.key else field
                    for field in current.definition.fields
                ),
            ),
        )
        assert selection_dependencies(updated, RecordQuery(), None) is None
