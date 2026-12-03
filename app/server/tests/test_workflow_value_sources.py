"""Typed sources describe values guaranteed by the invocation and loop item."""

from __future__ import annotations

from dataclasses import replace
from typing import TYPE_CHECKING
from uuid import UUID

import pytest

from mp_crm.core.workflows.actions import Action
from mp_crm.core.workflows.definition import Definition, Edge, Graph, Node, Trigger
from mp_crm.core.workflows.value_validation import (
    ValueType,
    check_reference,
    trigger_inputs,
    validate_graph,
)
from mp_crm.core.workflows.values import resolve_bound
from tests.test_workflow_record_reads import relation_decision

if TYPE_CHECKING:
    from pydantic import JsonValue

    from mp_crm.core.access.decision import RecordDecision
    from mp_crm.core.workflows.actions import ActionScope


def action_sources(scope: ActionScope) -> dict[str, ValueType]:
    action = Action(key="inspect", label="Inspect", object_key="Example", scope=scope)
    definition = Definition(
        name="Inspect action input",
        trigger=Trigger(
            kind="action",
            object_key="Example",
            config={"action": action.model_dump(mode="json")},
        ),
        graph=Graph(nodes=(Node(id="start", kind="trigger", label="Start"),), edges=()),
    )
    return trigger_inputs(definition, relation_decision())


@pytest.mark.parametrize("scope", ["object", "selection"])
@pytest.mark.parametrize("path", ["input.record", "input.record.id", "input.recordId"])
@pytest.mark.parametrize("tag", ["$ref", "$expr", "$template"])
def test_action_without_guaranteed_record_rejects_singular_input(
    scope: ActionScope, path: str, tag: str
) -> None:
    mapping: JsonValue = {tag: "{{ " + path + " }}" if tag == "$template" else path}
    graph = Graph(
        nodes=(
            Node(id="start", kind="trigger", label="Start"),
            Node(
                id="inspect",
                kind="condition",
                label="Inspect input",
                config={"left": mapping, "operator": "exists"},
            ),
        ),
        edges=(Edge(source="start", target="inspect"),),
    )
    errors: list[str] = []
    validate_graph(
        graph, {}, action_sources(scope), errors, {}, lambda _node, _decisions: ()
    )
    assert errors, f"{scope} action accepted unavailable {path}"
    assert path in str(errors)


def test_record_action_keeps_singular_sources_and_trigger_aliases() -> None:
    sources = action_sources("record")
    for path in ("input.record.id", "input.recordId", "trigger.id", "trigger.recordId"):
        assert check_reference(
            {"$expr": path}, ValueType("record_id", ("Example",)), sources
        )
    assert check_reference(
        {"$template": "Name: {{ trigger.name }}"}, ValueType("short_text"), sources
    )


@pytest.mark.parametrize("scope", ["object", "selection"])
@pytest.mark.parametrize("path", ["trigger", "trigger.id", "input.recordId.value"])
def test_nonrecord_action_rejects_reserved_legacy_aliases(
    scope: ActionScope, path: str
) -> None:
    graph = Graph(
        nodes=(
            Node(id="start", kind="trigger", label="Start"),
            Node(
                id="inspect",
                kind="condition",
                label="Inspect input",
                config={"left": {"$ref": path}, "operator": "exists"},
            ),
        ),
        edges=(Edge(source="start", target="inspect"),),
    )
    errors: list[str] = []
    validate_graph(
        graph, {}, action_sources(scope), errors, {}, lambda _node, _decisions: ()
    )
    assert errors
    assert path in str(errors)


@pytest.mark.parametrize(
    "path", ["input.payload.name", "input.record.id", "item.custom"]
)
def test_unstructured_manual_and_webhook_references_remain_supported(path: str) -> None:
    assert check_reference({"$ref": path}, ValueType("short_text"), {})


def loop_graph(items: str, mapping: JsonValue) -> Graph:
    nodes = [Node(id="start", kind="trigger", label="Start")]
    edges: list[Edge] = []
    if items == "steps.read.items":
        nodes.append(
            Node(
                id="read",
                kind="read",
                label="Read collection",
                config={"objectKey": "Example"},
            )
        )
        edges.append(Edge(source="start", target="read"))
    edges.append(Edge(source=nodes[-1].id, target="loop"))
    nodes.append(
        Node(
            id="loop",
            kind="foreach",
            label="Inspect records",
            config={"items": {"$expr": items}},
            body=Graph(
                nodes=(
                    Node(id="body", kind="trigger", label="Body"),
                    Node(
                        id="inspect",
                        kind="condition",
                        label="Inspect item",
                        config={"left": mapping, "operator": "exists"},
                    ),
                ),
                edges=(Edge(source="body", target="inspect"),),
            ),
        )
    )
    return Graph(nodes=tuple(nodes), edges=tuple(edges))


def bind_loop(
    graph: Graph, sources: dict[str, ValueType], decision: RecordDecision
) -> tuple[list[str], dict[str, JsonValue]]:
    errors: list[str] = []
    bindings: dict[str, JsonValue] = {}
    validate_graph(
        graph,
        {"Example": decision},
        sources,
        errors,
        {},
        lambda _node, _decisions: (),
        value_bindings=bindings,
    )
    return errors, bindings


@pytest.mark.parametrize("items", ["input.records", "steps.read.items"])
@pytest.mark.parametrize(
    ("mapping", "expected"),
    [
        ({"$expr": "item.id"}, str(UUID(int=1))),
        ({"$expr": "item.version + 1"}, 2),
        ({"$expr": "item.objectKey"}, "Example"),
        ({"$expr": "item.modelRevision"}, "model-1"),
        ({"$expr": "item.deletedAt"}, None),
        ({"$expr": "item.createdBy"}, str(UUID(int=2))),
        (
            {
                "$template": "{{ item.objectKey }} v{{ item.version }} / "
                "{{ item.modelRevision }} / {{ item.deletedAt }}"
            },
            "Example v1 / model-1 / ",
        ),
    ],
)
def test_full_record_loop_binds_complete_readable_envelope(
    items: str, mapping: JsonValue, expected: JsonValue
) -> None:
    graph = loop_graph(items, mapping)
    errors, bindings = bind_loop(
        graph, action_sources("selection"), relation_decision()
    )
    assert errors == []
    body = graph.nodes[-1].body
    assert body is not None
    result = resolve_bound(
        body.nodes[1].config,
        {
            "item": {
                "id": str(UUID(int=1)),
                "version": 1,
                "objectKey": "Example",
                "modelRevision": "model-1",
                "deletedAt": None,
                "createdBy": str(UUID(int=2)),
                "values": {"name": "Visible", "owner": None},
            }
        },
        bindings["loop/inspect"],
    )
    assert isinstance(result, dict)
    assert result["left"] == expected


def test_full_record_loop_does_not_expose_non_api_readable_fields() -> None:
    decision = relation_decision()
    hidden = replace(
        decision.definition.fields[0], id=UUID(int=3), key="hidden", api_read=False
    )
    definition = replace(
        decision.definition, fields=(*decision.definition.fields, hidden)
    )
    decision = replace(decision, definition=definition)
    graph = loop_graph("input.records", {"$expr": "item.values.hidden"})
    errors, _ = bind_loop(graph, action_sources("selection"), decision)
    assert errors
    assert "item.values.hidden" in str(errors)


def test_relation_loop_item_remains_an_identity_not_a_record_envelope() -> None:
    sources = {"input.related": ValueType("relation", ("Example",), many=True)}
    graph = loop_graph("input.related", {"$expr": "item"})
    errors, bindings = bind_loop(graph, sources, relation_decision())
    assert errors == []
    body = graph.nodes[-1].body
    assert body is not None
    identity = str(UUID(int=5))
    result = resolve_bound(
        body.nodes[1].config, {"item": identity}, bindings["loop/inspect"]
    )
    assert isinstance(result, dict)
    assert result["left"] == identity
    errors, _ = bind_loop(
        loop_graph("input.related", {"$expr": "item.id"}), sources, relation_decision()
    )
    assert errors
    assert "item.id" in str(errors)
