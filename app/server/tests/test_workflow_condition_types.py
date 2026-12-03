"""Publication typing survives durable checkpoints and uses runtime codecs."""

from uuid import uuid4

import pytest
from pydantic import JsonValue

from mp_crm.core.config import Settings
from mp_crm.core.workflows.checkpoints import decode_checkpoint, encode_checkpoint
from mp_crm.core.workflows.definition import Edge, Graph, Node
from mp_crm.core.workflows.dry_run import rehearse_node
from mp_crm.core.workflows.machine import Checkpoint, EffectResult, advance
from mp_crm.core.workflows.value_validation import ValueType, validate_graph


def graph(operator: str, right: JsonValue) -> Graph:
    return Graph(
        nodes=(
            Node(id="start", kind="trigger", label="Start"),
            Node(
                id="check",
                kind="condition",
                label="Check",
                config={
                    "left": {"$ref": "input.left"},
                    "operator": operator,
                    "right": right,
                },
            ),
            Node(id="end", kind="end", label="End"),
        ),
        edges=(
            Edge(source="start", target="check"),
            Edge(source="check", target="end", port="true"),
            Edge(source="check", target="end", port="false"),
        ),
    )


@pytest.mark.parametrize("literal", [False, True])
@pytest.mark.parametrize(
    ("statuses", "status", "expected"),
    [([200, 201, 204], 201, True), ([200, 204], 201, False), ([], 201, False)],
)
def test_http_numeric_membership_survives_validation_and_checkpoint(
    statuses: list[int], status: int, *, literal: bool, expected: bool
) -> None:
    left: JsonValue = (
        list(statuses) if literal else {"$ref": "steps.http.body.acceptedStatuses"}
    )
    definition = Graph(
        nodes=(
            Node(id="start", kind="trigger", label="Start"),
            Node(id="http", kind="http", label="HTTP", config={}),
            Node(
                id="check",
                kind="condition",
                label="Check",
                config={
                    "operator": "contains",
                    "left": left,
                    "right": {"$ref": "steps.http.status"},
                },
            ),
            Node(id="end", kind="end", label="End"),
        ),
        edges=(
            Edge(source="start", target="http"),
            Edge(source="http", target="check"),
            Edge(source="check", target="end", port="true"),
            Edge(source="check", target="end", port="false"),
        ),
    )
    errors: list[str] = []
    bindings = validate_graph(
        definition, {}, {}, errors, {}, lambda _node, _decisions: ()
    )
    assert not errors
    assert bindings == {"check": "json"}
    state = advance(Checkpoint.begin(definition, {}, bindings))
    state = advance(
        state,
        EffectResult(
            output={"status": status, "body": {"acceptedStatuses": list(statuses)}}
        ),
    )
    version = uuid4()
    restored = decode_checkpoint(encode_checkpoint(state, version), version, definition)
    assert advance(restored).frames[0].outputs["check"] is expected


@pytest.mark.parametrize(
    ("kind", "left", "right", "operation", "expected"),
    [
        ("decimal", "12500.75", 10000, "gt", True),
        ("currency", "12500.75", 15000, "lt", True),
        ("decimal", "12500.750", 12500.75, "equals", True),
        ("decimal", "9007199254740993.01", "9007199254740993.00", "gt", True),
        ("decimal", "9007199254740993.010", "9007199254740993.01", "equals", True),
        ("date", "2026-10-19", "2026-10-18", "gt", True),
        (
            "datetime",
            "2026-10-19T12:00:00+03:00",
            "2026-10-19T09:00:00Z",
            "equals",
            True,
        ),
        ("datetime", "2026-10-19T12:00:00+03:00", "2026-10-19T10:00:00Z", "lt", True),
        ("integer", 12501, 10000, "gt", True),
        ("decimal", None, 10000, "gt", False),
        ("decimal", None, None, "equals", True),
        ("short_text", "001", "1", "equals", False),
        ("short_text", "hello", "ell", "contains", True),
        ("short_text", "hello", "absent", "contains", False),
        ("boolean", False, 0, "equals", False),
    ],
)
def test_publication_and_durable_runtime_share_condition_semantics(
    kind: str, left: JsonValue, right: JsonValue, operation: str, *, expected: bool
) -> None:
    definition = graph(operation, right)
    original = definition.model_dump_json()
    errors: list[str] = []
    bindings = validate_graph(
        definition,
        {},
        {"input.left": ValueType(kind)},
        errors,
        {},
        lambda node, decisions: rehearse_node(node, decisions, Settings()),
    )
    assert not errors
    state = advance(Checkpoint.begin(definition, {"left": left}, bindings))
    version = uuid4()
    restored = decode_checkpoint(encode_checkpoint(state, version), version, definition)
    result = advance(restored)
    assert result.frames[0].outputs["check"] is expected
    assert definition.model_dump_json() == original


@pytest.mark.parametrize(
    ("left_type", "right_type"),
    [
        ("decimal", "short_text"),
        ("date", "datetime"),
        ("boolean", "boolean"),
        ("short_text", "short_text"),
    ],
)
def test_unsupported_typed_pairs_are_rejected_before_execution(
    left_type: str, right_type: str
) -> None:
    errors: list[str] = []
    validate_graph(
        graph("gt", {"$ref": "input.right"}),
        {},
        {"input.left": ValueType(left_type), "input.right": ValueType(right_type)},
        errors,
        {},
        lambda _node, _decisions: (),
    )
    assert errors
    assert "Check" in errors[0]


@pytest.mark.parametrize("kind", ["decimal", "date", "datetime"])
def test_two_typed_references_are_checked_using_their_real_codecs(kind: str) -> None:
    errors: list[str] = []
    bindings = validate_graph(
        graph("equals", {"$ref": "input.right"}),
        {},
        {"input.left": ValueType(kind), "input.right": ValueType(kind)},
        errors,
        {},
        lambda _node, _decisions: (),
    )
    assert not errors
    assert bindings == {"check": kind}
