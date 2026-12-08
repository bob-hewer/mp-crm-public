from __future__ import annotations

from typing import TYPE_CHECKING
from uuid import UUID

import pytest

from mp_crm.core.workflows.definition import (
    Definition,
    Edge,
    Graph,
    Node,
    Trigger,
    references,
)
from mp_crm.core.workflows.dry_run import mock_arguments, rehearse_record
from mp_crm.core.workflows.errors import WorkflowConfigurationError
from mp_crm.core.workflows.machine import Checkpoint, advance
from mp_crm.core.workflows.value_types import encode_type
from mp_crm.core.workflows.value_validation import (
    ValueType,
    check_reference,
    node_outputs,
    trigger_inputs,
    validate_graph,
    validate_node,
)
from mp_crm.core.workflows.values import resolve, resolve_bound
from mp_crm.records.errors import ValueValidationError
from tests.test_workflow_record_reads import relation_decision

if TYPE_CHECKING:
    from pydantic import JsonValue


def test_expression_calculates_instead_of_returning_mapping_json() -> None:
    expected = 101
    assert resolve({"$expr": "100 + 1"}, {}) == expected
    assert resolve({"$expr": "IF(true, ROUND(SUM(50,50)+1,0), 1/0)"}, {}) == expected


def test_template_interpolates_while_plain_text_remains_literal() -> None:
    context: dict[str, JsonValue] = {
        "input": {"record": {"id": "one", "values": {"name": "Анна"}}}
    }
    assert (
        resolve({"$template": "Привет, {{ trigger.name }}!"}, context)
        == "Привет, Анна!"
    )
    assert (
        resolve("Привет, {{ trigger.name }}!", context) == "Привет, {{ trigger.name }}!"
    )


def test_versioned_mappings_keep_legacy_and_strict_arithmetic_distinct() -> None:
    literal: JsonValue = {"$expr": "1 / 0", "version": 2}
    expected = 8
    assert resolve(literal, {}) == literal
    assert resolve({"$expr": "null + 8"}, {}) is None
    assert (
        resolve({"$expr": {"source": "{{ null + 8 }}", "version": 2}}, {}) == expected
    )
    assert (
        resolve({"$expr": {"source": '"{{ text }}"', "version": 2}}, {}) == "{{ text }}"
    )
    assert resolve({"$template": 'Status: {{ null . "new" }}!'}, {}) == "Status: !"
    assert (
        resolve(
            {"$template": {"source": 'Status: {{ null . "new" }}!', "version": 2}},
            {},
        )
        == "Status: new!"
    )
    assert resolve({"$expr": "1 / null"}, {}) is None
    with pytest.raises(WorkflowConfigurationError, match="Division by zero"):
        resolve({"$expr": {"source": "1 / null", "version": 2}}, {})


def test_versioned_mappings_validate_versions_and_keep_dependencies() -> None:
    assert references(
        {"$expr": {"source": "{{ trigger.amount + 1 }}", "version": 2}}
    ) == ("trigger.amount",)
    with pytest.raises(WorkflowConfigurationError):
        references({"$expr": {"source": "1", "version": 3}})


def test_expression_dependencies_include_quoted_node_paths() -> None:
    assert set(
        references(
            {"$expr": "ref('steps.node-with-hyphens.values.amount') + trigger.price"}
        )
    ) == {"steps.node-with-hyphens.values.amount", "trigger.price"}


def test_relation_coalesce_preserves_user_identity_for_assignee() -> None:
    assert check_reference(
        {"$expr": "coalesce(trigger.owner, ref('steps.request.user'))"},
        ValueType("record_id", ("User",)),
        {
            "trigger.owner": ValueType("relation", ("User",)),
            "steps.request.user": ValueType("relation", ("User",)),
        },
    )


def test_relation_expression_rejects_other_object_and_text_identity() -> None:
    values: tuple[JsonValue, ...] = (
        {"$expr": "trigger.contact"},
        {"$expr": f"'{UUID(int=1)}'"},
    )
    for value in values:
        with pytest.raises(ValueValidationError):
            check_reference(
                value,
                ValueType("record_id", ("User",)),
                {"trigger.contact": ValueType("relation", ("Contact",))},
            )


@pytest.mark.parametrize(
    ("kind", "element"),
    [("multi_email", "email"), ("string_array", "short_text"), ("multi_enum", "enum")],
)
def test_membership_filters_accept_matching_array_columns(
    kind: str, element: str
) -> None:
    assert check_reference(
        {"$ref": "parent.item.column"},
        ValueType(element, many=True),
        {"parent.item.column": ValueType(kind)},
    )


@pytest.mark.parametrize(
    ("kind", "value", "expected"),
    [
        ("short_text", "Singer", "Song: Singer"),
        ("integer", 12, "Song: 12"),
        ("boolean", True, "Song: true"),
        ("date", "2026-02-15", "Song: 2026-02-15"),
    ],
)
def test_dot_joins_converted_typed_outer_columns(
    kind: str, value: JsonValue, expected: str
) -> None:
    config: dict[str, JsonValue] = {
        "$expr": 'currentRecord.values.name . ": " . string(parent.item.column_2)'
    }
    types = {
        "currentRecord.values.name": ValueType("short_text"),
        "parent.item.column_2": ValueType(kind),
    }
    assert check_reference(config, ValueType("short_text"), types)
    binding: dict[str, JsonValue] = {
        "sources": {key: encode_type(item) for key, item in types.items()},
        "targets": {},
    }
    assert (
        resolve_bound(
            config,
            {
                "currentRecord": {"values": {"name": "Song"}},
                "parent": {"item": {"column_2": value}},
            },
            binding,
        )
        == expected
    )


def test_relation_array_keeps_cardinality_and_target_metadata() -> None:
    sources = {"trigger.owner": ValueType("relation", ("User",))}
    assert check_reference(
        {"$expr": "[trigger.owner]"},
        ValueType("relation", ("User",), many=True),
        sources,
    )
    with pytest.raises(ValueValidationError):
        check_reference(
            {"$expr": "[trigger.owner]"}, ValueType("record_id", ("User",)), sources
        )


def test_human_assignee_rejects_typed_contact_before_execution() -> None:
    with pytest.raises(ValueValidationError):
        validate_node(
            Node(
                id="approval",
                kind="approval",
                label="Approve",
                config={"assigneeId": {"$ref": "steps.read.id"}},
            ),
            {},
            {"steps.read.id": ValueType("record_id", ("Contact",))},
        )


def test_publication_compiles_typed_expression_bindings_without_rewriting_graph() -> (
    None
):
    graph = Graph(
        nodes=(
            Node(id="start", kind="trigger", label="Start"),
            Node(
                id="approval",
                kind="approval",
                label="Approve",
                config={
                    "assigneeId": {"$expr": "trigger.owner ?? null"},
                    "title": {"$template": "Согласовать {{ trigger.name }}"},
                },
            ),
            Node(id="end", kind="end", label="End"),
        ),
        edges=(
            Edge(source="start", target="approval"),
            Edge(source="approval", target="end"),
        ),
    )
    original = graph.model_dump_json()
    errors: list[str] = []
    bindings: dict[str, JsonValue] = {}
    validate_graph(
        graph,
        {},
        {
            "trigger.owner": ValueType("relation", ("User",)),
            "trigger.name": ValueType("short_text"),
        },
        errors,
        {},
        lambda _node, _decisions: (),
        value_bindings=bindings,
    )
    assert errors == []
    user = str(UUID(int=3))
    assert resolve_bound(
        graph.nodes[1].config,
        {"input": {"record": {"values": {"owner": user, "name": "Договор"}}}},
        bindings["approval"],
    ) == {
        "assigneeId": user,
        "title": "Согласовать Договор",
    }
    assert graph.model_dump_json() == original


def test_numeric_expression_uses_exact_destination_decimal_codec() -> None:
    binding: JsonValue = {
        "sources": {"trigger.price": encode_type(ValueType("currency", precision=2))},
        "targets": {"amount": encode_type(ValueType("currency", precision=2))},
    }
    assert resolve_bound(
        {"amount": {"$expr": "trigger.price + 100"}},
        {"input": {"record": {"values": {"price": "90071992547409.01"}}}},
        binding,
    ) == {"amount": "90071992547509.01"}


def test_condition_expression_is_bound_before_checkpoint_execution() -> None:
    graph = Graph(
        nodes=(
            Node(id="start", kind="trigger", label="Start"),
            Node(
                id="check",
                kind="condition",
                label="Check",
                config={
                    "left": {"$expr": "trigger.price + 100"},
                    "operator": "gt",
                    "right": "200.00",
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
    errors: list[str] = []
    bindings: dict[str, JsonValue] = {}
    conditions = validate_graph(
        graph,
        {},
        {"trigger.price": ValueType("currency", precision=2)},
        errors,
        {},
        lambda _node, _decisions: (),
        value_bindings=bindings,
    )
    assert errors == []
    state = Checkpoint.begin(
        graph, {"record": {"values": {"price": "150.01"}}}, conditions, bindings
    )
    assert advance(advance(state)).frames[0].outputs["check"] is True


def test_empty_array_cannot_be_used_as_one_human_assignee() -> None:
    with pytest.raises(ValueValidationError):
        check_reference({"$expr": "[]"}, ValueType("record_id", ("User",)), {})
    assert check_reference(
        {"$expr": "[]"}, ValueType("relation", ("User",), many=True), {}
    )


def test_expression_arrays_preserve_numeric_json_values() -> None:
    assert resolve({"$expr": "[100 + 1, 200 + 2]"}, {}) == [101, 202]


def test_record_outputs_keep_version_and_user_relation_types() -> None:
    sources = node_outputs(
        Node(
            id="read",
            kind="read",
            label="Read",
            config={"objectKey": "Example", "recordId": str(UUID(int=1))},
        ),
        {"Example": relation_decision()},
    )
    assert sources["steps.read.version"] == ValueType("integer")
    assert sources["steps.read.values.owner"] == ValueType("relation", ("User",))


def test_symbolic_relation_filter_does_not_skip_operator_validation() -> None:
    node = Node(
        id="read",
        kind="read",
        label="Read",
        config={
            "objectKey": "Example",
            "filters": [
                {"field": "owner", "op": "gt", "value": {"$ref": "input.owner"}}
            ],
        },
    )
    assert rehearse_record(node, mock_arguments(node.config), relation_decision())


def test_valid_symbolic_relation_filter_rehearses_using_typed_identity() -> None:
    node = Node(
        id="read",
        kind="read",
        label="Read",
        config={
            "objectKey": "Example",
            "filters": [
                {"field": "owner", "op": "eq", "value": {"$expr": "trigger.owner"}}
            ],
        },
    )
    assert rehearse_record(node, mock_arguments(node.config), relation_decision()) == ()


@pytest.mark.parametrize("literal", [False, True])
def test_foreach_string_array_provides_typed_item_for_expression(
    *, literal: bool
) -> None:
    body = Graph(
        nodes=(
            Node(id="body", kind="trigger", label="Body"),
            Node(
                id="result",
                kind="end",
                label="Result",
                config={"result": {"$expr": "item + '!'"}},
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
                config={"items": ["a", "b"] if literal else {"$ref": "input.words"}},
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
        {"input.words": ValueType("string_array")},
        errors,
        {},
        lambda _node, _decisions: (),
        value_bindings=bindings,
    )
    assert errors == []
    state = Checkpoint.begin(graph, {"words": ["a", "b"]}, conditions, bindings)
    while state.status == "running":
        state = advance(state)
    assert state.result == ["a!", "b!"]


def test_legacy_reference_only_graph_keeps_old_checkpoint_without_bindings() -> None:
    graph = Graph(
        nodes=(
            Node(id="start", kind="trigger", label="Start"),
            Node(
                id="end",
                kind="end",
                label="End",
                config={"result": {"$ref": "input.name"}},
            ),
        ),
        edges=(Edge(source="start", target="end"),),
    )
    bindings: dict[str, JsonValue] = {}
    errors: list[str] = []
    validate_graph(
        graph, {}, {}, errors, {}, lambda _node, _decisions: (), value_bindings=bindings
    )
    assert errors == []
    assert bindings == {}


def test_trigger_record_id_alias_matches_the_frozen_record_identity() -> None:
    identity = str(UUID(int=7))
    assert (
        resolve(
            {"$expr": "trigger.recordId"},
            {"input": {"record": {"id": identity, "values": {}}}},
        )
        == identity
    )


def test_whole_trigger_json_keeps_the_record_field_catalogue_closed() -> None:
    definition = Definition(
        name="Trigger payload",
        trigger=Trigger(kind="create", object_key="Example"),
        graph=Graph(nodes=(Node(id="start", kind="trigger", label="Start"),), edges=()),
    )
    sources = trigger_inputs(definition, relation_decision())
    assert check_reference({"$expr": "trigger"}, ValueType("json"), sources)
    with pytest.raises(ValueValidationError, match="Unknown typed workflow reference"):
        check_reference({"$expr": "trigger.unreadable"}, ValueType("json"), sources)


def test_json_response_leaf_can_be_mapped_as_json_without_inventing_identity() -> None:
    sources = {"steps.http.body": ValueType("json")}
    assert check_reference(
        {"$expr": "ref('steps.http.body.result')"}, ValueType("json"), sources
    )
    with pytest.raises(ValueValidationError):
        check_reference(
            {"$expr": "ref('steps.http.body.result')"},
            ValueType("record_id", ("User",)),
            sources,
        )


def test_template_formats_unknown_json_scalar_but_rejects_object_values() -> None:
    binding: JsonValue = {
        "sources": {"steps.http.body.name": encode_type(ValueType("json"))},
        "targets": {"": encode_type(ValueType("short_text"))},
    }
    value: JsonValue = {"$template": "Ответ: {{ ref('steps.http.body.name') }}"}
    assert (
        resolve_bound(value, {"steps": {"http": {"body": {"name": "Готово"}}}}, binding)
        == "Ответ: Готово"
    )
    with pytest.raises(WorkflowConfigurationError, match="scalar"):
        resolve_bound(
            value,
            {"steps": {"http": {"body": {"name": {"nested": "object"}}}}},
            binding,
        )


@pytest.mark.parametrize(
    "source",
    [
        "process.exit()",
        "let x = 1; x",
        "ref(trigger.name)",
        "elapsedSeconds(datetimeValue('2026-01-01T00:00:00Z'))",
        "a" * 4097,
    ],
)
def test_workflow_expression_rejects_unbounded_or_impure_code(source: str) -> None:
    with pytest.raises(WorkflowConfigurationError):
        resolve({"$expr": source}, {})
