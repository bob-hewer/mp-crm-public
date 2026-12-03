"""Compact durable state resolves graph identities against one pinned definition."""

import json
from typing import Literal
from uuid import UUID

from pydantic import Field, JsonValue

from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.core.workflows.call_contracts import target_id
from mp_crm.core.workflows.definition import Graph, WorkflowModel
from mp_crm.core.workflows.errors import invalid
from mp_crm.core.workflows.machine import (
    MAX_ITERATIONS,
    MAX_TRANSITIONS,
    CallContext,
    Checkpoint,
    Frame,
    arguments,
)


class StoredFrame(WorkflowModel):
    call: CallContext | None = None
    graph_path: tuple[str, ...]
    node_id: str
    outputs: dict[str, JsonValue]
    triggered: bool
    index: int = Field(ge=0, le=MAX_ITERATIONS)
    results: tuple[JsonValue, ...]
    records: dict[str, JsonValue] = Field(default_factory=dict)


class StoredCheckpoint(WorkflowModel):
    format_version: Literal[2] = 2
    version_id: UUID
    frames: tuple[StoredFrame, ...] = Field(min_length=1)
    inputs: dict[str, JsonValue]
    conflict_task_id: str | None = None
    conflict_inputs: dict[str, JsonValue] = Field(default_factory=dict)
    condition_types: dict[str, str] = Field(default_factory=dict)
    value_bindings: dict[str, JsonValue] = Field(default_factory=dict)
    status: Literal["running", "waiting", "succeeded", "failed", "cancelled"]
    transitions: int = Field(ge=0, le=MAX_TRANSITIONS)
    result: JsonValue


def encode_checkpoint(state: Checkpoint, version_id: UUID) -> str:
    """Only trusted, already typed machine state reaches this storage boundary."""
    stored = StoredCheckpoint.model_construct(
        format_version=2,
        version_id=version_id,
        frames=tuple(
            StoredFrame.model_construct(
                _fields_set=None,
                **({"call": frame.call} if frame.call else {}),
                graph_path=frame.graph_path,
                node_id=frame.node_id,
                outputs={
                    key: value
                    for key, value in frame.outputs.items()
                    if key != frame.graph.start().id
                },
                triggered=frame.graph.start().id in frame.outputs,
                index=frame.index,
                results=frame.results,
                **({"records": frame.records} if frame.records else {}),
            )
            for frame in state.frames
        ),
        inputs=state.inputs,
        conflict_task_id=state.conflict_task_id,
        conflict_inputs=state.conflict_inputs,
        condition_types=state.condition_types,
        value_bindings=state.value_bindings,
        status=state.status,
        transitions=state.transitions,
        result=state.result,
    )
    # Existing workflows need no new wire field; their checkpoints retain the
    # previous compact format. New expression runs pin their typed bindings.
    return stored.model_dump_json(
        exclude={"value_bindings"} if not state.value_bindings else None,
        exclude_unset=True,
    )


def _graph(root: Graph, path: tuple[str, ...]) -> Graph:
    graph = root
    for node_id in path:
        body = graph.node(node_id).body
        if body is None:
            invalid("Checkpoint graph path does not reference a foreach body")
        graph = body
    return graph


def _frame(
    frame: StoredFrame,
    root: Graph,
    expected_path: tuple[str, ...],
    inputs: dict[str, JsonValue],
    items: tuple[JsonValue, ...],
) -> Frame:
    if frame.graph_path != expected_path:
        invalid("Checkpoint frame nesting does not match the pinned graph")
    graph = root
    graph.node(frame.node_id)
    if items and frame.index >= len(items):
        invalid("Checkpoint iteration is outside its item collection")
    # Values were validated by StoredCheckpoint; re-validating Frame would also
    # traverse the immutable graph at every transition.
    return Frame.model_construct(
        call=frame.call,
        graph=graph,
        graph_path=frame.graph_path,
        node_id=frame.node_id,
        outputs={graph.start().id: inputs, **frame.outputs}
        if frame.triggered
        else frame.outputs,
        items=items,
        index=frame.index,
        results=frame.results,
        records=frame.records,
    )


def parse_checkpoint(source: str) -> StoredCheckpoint | Checkpoint:
    document: object = json.loads(source)
    if not is_string_object(document):
        invalid("Checkpoint must be an object")
    if "format_version" not in document:
        return Checkpoint.model_validate(document)
    return StoredCheckpoint.model_validate(document)


def decode_checkpoint(
    source: str | StoredCheckpoint | Checkpoint,
    version_id: UUID,
    graph: Graph,
    called_graphs: dict[tuple[UUID, UUID], Graph] | None = None,
) -> Checkpoint:
    """Resolve each frame against the immutable version selected on entry."""
    stored = parse_checkpoint(source) if isinstance(source, str) else source
    if isinstance(stored, Checkpoint):
        legacy = stored
        frames: list[Frame] = []
        path: tuple[str, ...] = ()
        for frame in legacy.frames:
            pinned = _graph(graph, path)
            if frame.graph != pinned:
                invalid("Legacy checkpoint graph differs from its pinned definition")
            frames.append(
                frame.model_copy(update={"graph": pinned, "graph_path": path})
            )
            path = (*path, frame.node_id)
        return legacy.model_copy(update={"frames": tuple(frames)})
    if stored.version_id != version_id:
        invalid("Checkpoint belongs to a different pinned workflow version")
    return Checkpoint.model_construct(
        frames=_hydrate(stored, graph, called_graphs or {}),
        inputs=stored.inputs,
        conflict_task_id=stored.conflict_task_id,
        conflict_inputs=stored.conflict_inputs,
        condition_types=stored.condition_types,
        value_bindings=stored.value_bindings,
        status=stored.status,
        transitions=stored.transitions,
        result=stored.result,
    )


def _hydrate(
    stored: StoredCheckpoint,
    graph: Graph,
    called_graphs: dict[tuple[UUID, UUID], Graph],
) -> tuple[Frame, ...]:
    hydrated: list[Frame] = []
    path = ()
    scoped_inputs = stored.inputs
    for frame in stored.frames:
        pinned_graph = graph
        items: tuple[JsonValue, ...] = ()
        if frame.call and (
            not hydrated or hydrated[-1].graph.node(hydrated[-1].node_id).kind != "call"
        ):
            invalid("Unexpected subworkflow checkpoint frame")
        if hydrated:
            parent = Checkpoint.model_construct(
                frames=tuple(hydrated),
                inputs=stored.inputs,
                value_bindings=stored.value_bindings,
            )
            owner = hydrated[-1].graph.node(hydrated[-1].node_id)
            if owner.kind == "call" and frame.call:
                child = called_graphs.get(
                    (frame.call.workflow_id, frame.call.version_id)
                )
                if child is None or target_id(owner.config) != frame.call.workflow_id:
                    invalid("Pinned subworkflow version is unavailable")
                scoped_inputs = frame.call.inputs
                hydrated.append(_frame(frame, child, path, scoped_inputs, ()))
                path = (*path, frame.node_id)
                continue
            if owner.kind != "foreach" or owner.body is None:
                invalid("Invalid nested workflow checkpoint")
            pinned_graph = owner.body
            collection = arguments(parent).get("items")
            if (
                not isinstance(collection, list)
                or not 0 < len(collection) <= MAX_ITERATIONS
            ):
                invalid("Checkpoint foreach collection is invalid")
            items = tuple(collection)
        hydrated.append(_frame(frame, pinned_graph, path, scoped_inputs, items))
        path = (*path, frame.node_id)
    return tuple(hydrated)
