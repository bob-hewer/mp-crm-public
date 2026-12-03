from __future__ import annotations

import pytest
from pydantic import ValidationError

from mp_crm.core.workflows.definition import Edge, Graph, Node
from mp_crm.core.workflows.machine import (
    Checkpoint,
    EffectResult,
    advance,
    arguments,
    current_node,
)
from mp_crm.core.workflows.values import resolve


def node(key: str, kind: str = "end") -> Node:
    return Node.model_validate({"id": key, "kind": kind, "label": key})


def test_effect_cannot_report_success_without_adapter_result() -> None:
    graph = Graph(
        nodes=(node("start", "trigger"), node("effect", "create"), node("end")),
        edges=(
            Edge(source="start", target="effect"),
            Edge(source="effect", target="end"),
        ),
    )
    state = advance(Checkpoint.begin(graph, {}))
    with pytest.raises(ValueError, match="adapter result"):
        advance(state)
    result = advance(state, EffectResult(output={"id": "created"}))
    assert result.frames[-1].outputs["effect"] == {"id": "created"}
    assert "effect" not in state.frames[-1].outputs


def test_branch_and_restart_checkpoint() -> None:
    graph = Graph(
        nodes=(
            node("start", "trigger"),
            Node(
                id="choice",
                kind="condition",
                label="If",
                config={
                    "left": {"$ref": "input.ready"},
                    "operator": "equals",
                    "right": True,
                },
            ),
            node("yes"),
            node("no"),
        ),
        edges=(
            Edge(source="start", target="choice"),
            Edge(source="choice", target="yes", port="true"),
            Edge(source="choice", target="no", port="false"),
        ),
    )
    state = advance(Checkpoint.begin(graph, {"ready": True}))
    restored = Checkpoint.model_validate_json(state.model_dump_json())
    assert current_node(advance(restored)).id == "yes"
    assert advance(advance(restored)).status == "succeeded"


def test_reject_reference_from_one_branch_after_merge() -> None:
    with pytest.raises(ValidationError, match="every path"):
        Graph(
            nodes=(
                node("start", "trigger"),
                node("choice", "condition"),
                node("yes", "read"),
                node("no", "read"),
                Node(
                    id="end",
                    kind="end",
                    label="End",
                    config={"result": {"$ref": "steps.yes.id"}},
                ),
            ),
            edges=(
                Edge(source="start", target="choice"),
                Edge(source="choice", target="yes", port="true"),
                Edge(source="choice", target="no", port="false"),
                Edge(source="yes", target="end"),
                Edge(source="no", target="end"),
            ),
        )


def test_reject_cycles_and_missing_ports() -> None:
    with pytest.raises(ValidationError):
        Graph(
            nodes=(node("start", "trigger"), node("loop", "read")),
            edges=(
                Edge(source="start", target="loop"),
                Edge(source="loop", target="start"),
            ),
        )
    with pytest.raises(ValidationError):
        Graph(nodes=(node("start", "trigger"), node("end")), edges=())


def test_foreach_isolated_outputs_and_checkpoint_roundtrip() -> None:
    body = Graph(
        nodes=(
            node("start", "trigger"),
            Node(
                id="end",
                kind="end",
                label="End",
                config={"result": {"$ref": "item.id"}},
            ),
        ),
        edges=(Edge(source="start", target="end"),),
    )
    graph = Graph(
        nodes=(
            node("start", "trigger"),
            Node(
                id="each",
                kind="foreach",
                label="Each",
                config={"items": {"$ref": "input.rows"}},
                body=body,
            ),
            Node(
                id="end",
                kind="end",
                label="End",
                config={"result": {"$ref": "steps.each"}},
            ),
        ),
        edges=(Edge(source="start", target="each"), Edge(source="each", target="end")),
    )
    state = Checkpoint.begin(graph, {"rows": [{"id": "a"}, {"id": "b"}]})
    for _ in range(20):
        if state.status == "succeeded":
            break
        state = Checkpoint.model_validate_json(advance(state).model_dump_json())
    assert state.status == "succeeded"
    assert state.result == ["a", "b"]


def test_missing_reference_is_not_silent_null() -> None:
    with pytest.raises(ValueError, match="Unavailable"):
        resolve({"$ref": "input.missing"}, {"input": {}})
    assert resolve({"$ref": "input.zero"}, {"input": {"zero": 0}}) == 0


def test_nested_arguments_do_not_interpolate_literal_strings() -> None:
    graph = Graph(
        nodes=(
            Node(
                id="start",
                kind="trigger",
                label="Start",
                config={"text": "input.secret"},
            ),
            node("end"),
        ),
        edges=(Edge(source="start", target="end"),),
    )
    assert arguments(Checkpoint.begin(graph, {"secret": "hidden"})) == {
        "text": "input.secret"
    }


@pytest.mark.parametrize("ready", [True, False])
def test_unconnected_condition_output_completes(*, ready: bool) -> None:
    graph = Graph(
        nodes=(
            node("start", "trigger"),
            Node(
                id="choice",
                kind="condition",
                label="Choice",
                config={"operator": "equals", "left": ready, "right": True},
            ),
        ),
        edges=(Edge(source="start", target="choice"),),
    )
    state = advance(advance(Checkpoint.begin(graph, {})))
    assert state.status == "succeeded"
    assert state.result is ready


def test_terminal_effect_requires_result_and_returns_it() -> None:
    graph = Graph(
        nodes=(node("start", "trigger"), node("last", "create")),
        edges=(Edge(source="start", target="last"),),
    )
    state = advance(Checkpoint.begin(graph, {}))
    with pytest.raises(ValueError, match="adapter result"):
        advance(state)
    result = advance(state, EffectResult(output={"id": "created"}))
    assert result.status == "succeeded"
    assert result.result == {"id": "created"}


def test_nested_terminal_foreach_unwinds_all_frames() -> None:
    body = Graph(
        nodes=(node("start", "trigger"), node("last", "create")),
        edges=(Edge(source="start", target="last"),),
    )
    for _ in range(2):
        body = Graph(
            nodes=(
                node("start", "trigger"),
                Node(
                    id="each",
                    kind="foreach",
                    label="Each",
                    body=body,
                    config={"items": [1, 2]},
                ),
            ),
            edges=(Edge(source="start", target="each"),),
        )
    state = Checkpoint.begin(body, {})
    for _ in range(30):
        if state.status == "succeeded":
            break
        effect = (
            EffectResult(output="done")
            if current_node(state).kind == "create"
            else None
        )
        state = Checkpoint.model_validate_json(advance(state, effect).model_dump_json())
    assert state.status == "succeeded"
    assert state.result == [["done", "done"], ["done", "done"]]


def test_trigger_only_and_empty_terminal_loop_complete() -> None:
    body = Graph(nodes=(node("start", "trigger"),), edges=())
    assert advance(Checkpoint.begin(body, {"value": 1})).result == {"value": 1}
    graph = Graph(
        nodes=(
            node("start", "trigger"),
            Node(
                id="each", kind="foreach", label="Each", body=body, config={"items": []}
            ),
        ),
        edges=(Edge(source="start", target="each"),),
    )
    result = advance(advance(Checkpoint.begin(graph, {})))
    assert result.status == "succeeded"
    assert result.result == []
