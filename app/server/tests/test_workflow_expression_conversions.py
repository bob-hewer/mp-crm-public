"""Explicit JSON conversions preserve exact numbers and workflow identity types."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest

from mp_crm.core.workflows.definition import Edge, Graph, Node
from mp_crm.core.workflows.errors import WorkflowConfigurationError
from mp_crm.core.workflows.machine import Checkpoint, advance
from mp_crm.core.workflows.value_types import ValueType, encode_type
from mp_crm.core.workflows.value_validation import check_reference, validate_graph
from mp_crm.core.workflows.values import resolve, resolve_bound
from mp_crm.records.errors import ValueValidationError

if TYPE_CHECKING:
    from pydantic import JsonValue


@pytest.mark.parametrize("raw", ["150.25", 150.25, "1.5025e2"])
def test_json_number_conversion_uses_exact_target_currency_precision(
    raw: JsonValue,
) -> None:
    expression: JsonValue = {"$expr": "number(ref('steps.http.body.price')) + 100"}
    source = ValueType("json")
    target = ValueType("currency", precision=2)
    assert check_reference(expression, target, {"steps.http.body": source})
    assert (
        resolve_bound(
            expression,
            {"steps": {"http": {"body": {"price": raw}}}},
            {
                "sources": {"steps.http.body.price": encode_type(source)},
                "targets": {"": encode_type(target)},
            },
        )
        == "250.25"
    )


@pytest.mark.parametrize("raw", [True, {"value": 2}, "NaN", "Infinity", "1e100000000"])
def test_json_number_conversion_rejects_non_numeric_or_unbounded_values(
    raw: JsonValue,
) -> None:
    with pytest.raises(WorkflowConfigurationError):
        resolve({"$expr": "number(input.value)"}, {"input": {"value": raw}})


@pytest.mark.parametrize(
    ("raw", "expected"), [(True, "true"), (12.5, "12.5"), (None, "")]
)
def test_json_string_conversion_accepts_scalar_values(
    raw: JsonValue, expected: str
) -> None:
    assert (
        resolve({"$expr": "string(input.value)"}, {"input": {"value": raw}}) == expected
    )


def test_string_conversion_rejects_objects_and_cannot_fabricate_user_identity() -> None:
    value: JsonValue = {"$expr": "string(ref('steps.http.body.owner'))"}
    with pytest.raises(WorkflowConfigurationError, match="scalar"):
        resolve(value, {"steps": {"http": {"body": {"owner": {"id": "one"}}}}})
    with pytest.raises(ValueValidationError):
        check_reference(
            value,
            ValueType("record_id", ("User",)),
            {"steps.http.body": ValueType("json")},
        )


@pytest.mark.parametrize("raw", [None, "words", {"items": []}, list(range(501))])
def test_json_array_conversion_checks_shape_and_iteration_bound(raw: JsonValue) -> None:
    with pytest.raises(WorkflowConfigurationError):
        resolve({"$expr": "array(input.value)"}, {"input": {"value": raw}})


def test_json_array_conversion_provides_foreach_item_fields_to_typed_expressions() -> (
    None
):
    body = Graph(
        nodes=(
            Node(id="body", kind="trigger", label="Body"),
            Node(
                id="result",
                kind="end",
                label="Result",
                config={"result": {"$expr": "number(item.price) + 100"}},
            ),
        ),
        edges=(Edge(source="body", target="result"),),
    )
    graph = Graph(
        nodes=(
            Node(id="start", kind="trigger", label="Start"),
            Node(
                id="loop",
                kind="foreach",
                label="Loop",
                config={"items": {"$expr": "array(input.items)"}},
                body=body,
            ),
            Node(
                id="end",
                kind="end",
                label="End",
                config={"result": {"$ref": "steps.loop"}},
            ),
        ),
        edges=(Edge(source="start", target="loop"), Edge(source="loop", target="end")),
    )
    errors: list[str] = []
    bindings: dict[str, JsonValue] = {}
    conditions = validate_graph(
        graph,
        {},
        {"input.items": ValueType("json")},
        errors,
        {},
        lambda _node, _decisions: (),
        value_bindings=bindings,
    )
    assert errors == []
    state = Checkpoint.begin(
        graph, {"items": [{"price": "0.25"}, {"price": "1.50"}]}, conditions, bindings
    )
    while state.status == "running":
        state = advance(state)
    assert state.result == ["100.25", "101.5"]
