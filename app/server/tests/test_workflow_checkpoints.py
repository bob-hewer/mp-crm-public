"""Pinned compact checkpoints preserve every transition, including nested loops."""

from __future__ import annotations

import json
from time import perf_counter
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest

from mp_crm.core.workflows.checkpoints import decode_checkpoint, encode_checkpoint
from mp_crm.core.workflows.definition import Edge, Graph, Node
from mp_crm.core.workflows.machine import (
    Checkpoint,
    advance,
    argument_context,
    current_node,
)
from mp_crm.core.workflows.value_types import ValueType, encode_type

if TYPE_CHECKING:
    from pydantic import JsonValue


def loop_graph(*, nested: bool = False, pause: Node | None = None) -> Graph:
    body = Graph(
        nodes=(
            Node(id="start", kind="trigger", label="Start"),
            *((pause,) if pause else ()),
            Node(
                id="end",
                kind="end",
                label="Result",
                config={"result": {"$ref": "item"}},
            ),
        ),
        edges=(
            Edge(source="start", target=pause.id),
            Edge(source=pause.id, target="end"),
        )
        if pause
        else (Edge(source="start", target="end"),),
    )
    if nested:
        body = _loop(body, "item")
    return _loop(body, "input.rows")


def _loop(body: Graph, source: str) -> Graph:
    return Graph(
        nodes=(
            Node(id="start", kind="trigger", label="Start"),
            Node(
                id="each",
                kind="foreach",
                label="Each",
                config={"items": {"$ref": source}},
                body=body,
            ),
            Node(
                id="end",
                kind="end",
                label="Result",
                config={"result": {"$ref": "steps.each"}},
            ),
        ),
        edges=(Edge(source="start", target="each"), Edge(source="each", target="end")),
    )


def test_nested_contact_snapshot_and_parent_row_survive_compact_restart() -> None:
    version = uuid4()
    graph = loop_graph(nested=True)
    state = Checkpoint.begin(graph, {"rows": [["contact-A"]]})
    for _ in range(4):
        state = advance(state)
    frame = state.frames[-1]
    state = state.model_copy(
        update={
            "frames": (
                *state.frames[:-1],
                frame.model_copy(
                    update={"records": {"contact-A": {"values": {"name": "Анна"}}}}
                ),
            )
        }
    )
    resumed = decode_checkpoint(encode_checkpoint(state, version), version, graph)
    context = argument_context(resumed)
    assert context["currentRecord"] == {"values": {"name": "Анна"}}
    assert context["parent"] == {"item": ["contact-A"], "index": 0}
    assert context["item"] == "contact-A"


@pytest.mark.parametrize("count", [10, 100, 500])
def test_compact_checkpoint_restarts_every_transition_and_measures_cost(
    count: int,
) -> None:
    graph = loop_graph()
    version = uuid4()
    state = Checkpoint.begin(graph, {"rows": list(range(count))})
    compact_bytes = embedded_bytes = 0
    encode_seconds = decode_seconds = step_seconds = 0.0
    checkpoints = 0
    while True:
        started = perf_counter()
        compact = encode_checkpoint(state, version)
        encode_seconds += perf_counter() - started
        embedded = state.model_dump_json()
        compact_bytes += len(compact.encode())
        embedded_bytes += len(embedded.encode())
        started = perf_counter()
        restored = decode_checkpoint(compact, version, graph)
        decode_seconds += perf_counter() - started
        assert restored == state
        assert all(
            frame.graph is graph or frame.graph is graph.node("each").body
            for frame in restored.frames
        )
        checkpoints += 1
        if restored.status == "succeeded":
            break
        started = perf_counter()
        state = advance(restored)
        step_seconds += perf_counter() - started
    assert state.result == list(range(count))
    assert checkpoints == count * 2 + 4
    assert compact_bytes < embedded_bytes
    print(  # noqa: T201 - explicit reproducible evidence with pytest -s.
        json.dumps(
            {
                "iterations": count,
                "checkpoints": checkpoints,
                "compactBytes": compact_bytes,
                "embeddedBytes": embedded_bytes,
                "encodeMs": round(encode_seconds * 1000, 3),
                "decodeMs": round(decode_seconds * 1000, 3),
                "stepMs": round(step_seconds * 1000, 3),
            }
        )
    )


@pytest.mark.parametrize("nested", [False, True])
def test_nested_and_large_results_survive_legacy_upgrade(*, nested: bool) -> None:
    graph = loop_graph(nested=nested)
    version = uuid4()
    values: list[JsonValue] = ["x" * 4096, "y" * 4096]
    rows: list[JsonValue] = [values, list(reversed(values))] if nested else values
    state = Checkpoint.begin(graph, {"rows": rows})
    upgraded = False
    while state.status == "running":
        state = advance(state)
        if len(state.frames) == (3 if nested else 2) and not upgraded:
            # Pre-change durable rows did not contain graph_path either.
            document = json.loads(state.model_dump_json())
            for frame in document["frames"]:
                del frame["graph_path"]
            state = decode_checkpoint(json.dumps(document), version, graph)
            upgraded = True
        compact = encode_checkpoint(state, version)
        assert '"graph":' not in compact
        state = decode_checkpoint(compact, version, graph)
    assert upgraded
    assert state.result == rows


def test_compact_state_rejects_wrong_version_and_invalid_frame_identity() -> None:
    graph = loop_graph()
    version = uuid4()
    state = advance(advance(Checkpoint.begin(graph, {"rows": [1]})))
    encoded = encode_checkpoint(state, version)
    with pytest.raises(ValueError, match="different pinned"):
        decode_checkpoint(encoded, uuid4(), graph)
    document = json.loads(encoded)
    document["frames"][1]["graph_path"] = []
    with pytest.raises(ValueError, match="nesting"):
        decode_checkpoint(json.dumps(document), version, graph)
    document = json.loads(encoded)
    document["frames"][1]["node_id"] = "missing"
    with pytest.raises(ValueError, match="missing node"):
        decode_checkpoint(json.dumps(document), version, graph)


def test_legacy_snapshot_cannot_override_pinned_graph() -> None:
    graph = loop_graph()
    state = Checkpoint.begin(graph, {"rows": []})
    document = json.loads(state.model_dump_json())
    document["frames"][0]["graph"]["nodes"][0]["label"] = "Altered snapshot"
    with pytest.raises(ValueError, match="differs"):
        decode_checkpoint(json.dumps(document), uuid4(), graph)


def test_runtime_indices_survive_graph_copy_and_checkpoint_roundtrip() -> None:
    graph = loop_graph().model_copy(deep=True)
    state = Checkpoint.begin(graph, {"rows": []})
    assert graph.start() is graph.node("start")
    assert graph.successor("start") == "each"
    assert current_node(advance(state)) is graph.node("each")


def test_typed_expressions_survive_restart_inside_foreach() -> None:
    body = Graph(
        nodes=(
            Node(id="start", kind="trigger", label="Start"),
            Node(
                id="end",
                kind="end",
                label="Result",
                config={"result": {"$expr": "item + 1"}},
            ),
        ),
        edges=(Edge(source="start", target="end"),),
    )
    graph = _loop(body, "input.rows")
    bindings: dict[str, JsonValue] = {
        "each/end": {
            "sources": {"item": encode_type(ValueType("decimal", precision=2))},
            "targets": {"result": encode_type(ValueType("decimal", precision=2))},
        },
    }
    version = uuid4()
    state = Checkpoint.begin(graph, {"rows": ["2.30", "9.99"]}, value_bindings=bindings)
    while state.status == "running":
        state = decode_checkpoint(encode_checkpoint(state, version), version, graph)
        assert state.value_bindings == bindings
        state = advance(state)
    assert state.result == ["3.30", "10.99"]
    legacy = Checkpoint.begin(loop_graph(), {"rows": []})
    assert "value_bindings" not in json.loads(encode_checkpoint(legacy, uuid4()))
