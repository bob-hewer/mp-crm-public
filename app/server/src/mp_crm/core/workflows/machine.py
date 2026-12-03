"""One deterministic transition per checkpoint; effects belong to trusted adapters."""

from __future__ import annotations

from typing import Literal
from uuid import UUID  # noqa: TC003 - runtime Pydantic checkpoint schema.

from pydantic import Field, JsonValue

from mp_crm.core.workflows.definition import Graph, Node, WorkflowModel
from mp_crm.core.workflows.errors import invalid
from mp_crm.core.workflows.limits import MAX_ITERATIONS
from mp_crm.core.workflows.values import condition, resolve_bound

MAX_TRANSITIONS = 10_000


class EffectResult(WorkflowModel):
    output: JsonValue


class CallContext(WorkflowModel):
    workflow_id: UUID
    version_id: UUID
    inputs: dict[str, JsonValue]


class Frame(WorkflowModel):
    call: CallContext | None = None
    graph: Graph
    graph_path: tuple[str, ...] = ()
    node_id: str
    outputs: dict[str, JsonValue] = Field(default_factory=dict)
    items: tuple[JsonValue, ...] = ()
    index: int = 0
    results: tuple[JsonValue, ...] = ()
    records: dict[str, JsonValue] = Field(default_factory=dict)


class Checkpoint(WorkflowModel):
    frames: tuple[Frame, ...]
    inputs: dict[str, JsonValue]
    condition_types: dict[str, str] = Field(default_factory=dict)
    value_bindings: dict[str, JsonValue] = Field(default_factory=dict)
    status: Literal["running", "waiting", "succeeded", "failed", "cancelled"] = (
        "running"
    )
    transitions: int = 0
    result: JsonValue = None
    conflict_task_id: str | None = None
    conflict_inputs: dict[str, JsonValue] = Field(default_factory=dict)

    @classmethod
    def begin(
        cls,
        graph: Graph,
        inputs: dict[str, JsonValue],
        condition_types: dict[str, str] | None = None,
        value_bindings: dict[str, JsonValue] | None = None,
    ) -> Checkpoint:
        return cls(
            frames=(Frame(graph=graph, node_id=graph.start().id),),
            inputs=inputs,
            condition_types=condition_types or {},
            value_bindings=value_bindings or {},
        )


def current_node(state: Checkpoint) -> Node:
    frame = state.frames[-1]
    return frame.graph.node(frame.node_id)


def arguments(state: Checkpoint) -> dict[str, JsonValue]:
    frame = state.frames[-1]
    node = current_node(state)
    result = resolve_bound(
        node.config,
        argument_context(state),
        state.value_bindings.get("/".join((*frame.graph_path, node.id))),
    )
    if not isinstance(result, dict):
        invalid("Node arguments must be an object")
    return result


def active_inputs(state: Checkpoint) -> dict[str, JsonValue]:
    return next(
        (frame.call.inputs for frame in reversed(state.frames) if frame.call),
        state.inputs,
    )


def argument_context(state: Checkpoint) -> dict[str, JsonValue]:
    frame = state.frames[-1]
    context: dict[str, JsonValue] = {
        "input": active_inputs(state),
        "steps": frame.outputs,
    }
    scope: dict[str, JsonValue] = {}
    for owner in state.frames:
        if owner.call:
            scope = {}
        if owner.items:
            item = owner.items[owner.index]
            scope = {
                "item": item,
                "index": owner.index,
                **({"parent": scope} if scope else {}),
            }
            if isinstance(item, str) and item in owner.records:
                scope["currentRecord"] = owner.records[item]
    context.update(scope)
    return context


def _effect_output(node: Node, effect: EffectResult | None) -> JsonValue:
    if node.kind not in {"trigger", "condition", "foreach", "end"} and effect is None:
        invalid("An effect node requires an adapter result in the same transaction")
    return effect.output if effect is not None else None


def advance(state: Checkpoint, effect: EffectResult | None = None) -> Checkpoint:
    """Caller persists this state together with its internal effect, in one UoW."""
    return advance_with_output(state, effect)[0]


def advance_with_output(
    state: Checkpoint, effect: EffectResult | None = None
) -> tuple[Checkpoint, JsonValue]:
    """Keep this step's output even when completing it resets or removes its frame."""
    if state.status != "running" or state.transitions >= MAX_TRANSITIONS:
        invalid("Execution is not runnable or exceeded its transition budget")
    node = current_node(state)
    output = _effect_output(node, effect)
    frame = state.frames[-1]
    frames = state.frames[:-1]
    config = arguments(state)
    port = "next"
    if node.kind == "condition":
        output = condition(
            config, state.condition_types.get("/".join((*frame.graph_path, node.id)))
        )
        port = "true" if output else "false"
    if node.kind == "trigger":
        output = active_inputs(state)
    if node.kind == "foreach":
        items = config.get("items")
        if (
            not isinstance(items, list)
            or len(items) > MAX_ITERATIONS
            or node.body is None
        ):
            invalid("Foreach needs a bounded array and a body graph")
        if items:
            child = Frame(
                graph=node.body,
                graph_path=(*frame.graph_path, node.id),
                node_id=node.body.start().id,
                items=tuple(items),
            )
            return (
                state.model_copy(
                    update={
                        "frames": (*state.frames, child),
                        "transitions": state.transitions + 1,
                    }
                ),
                None,
            )
        output = []
    if node.kind == "end":
        output = config.get("result")
    return _complete(state, frame, frames, output, port=port), output


def _complete(
    state: Checkpoint,
    frame: Frame,
    frames: tuple[Frame, ...],
    output: JsonValue,
    *,
    port: str = "next",
) -> Checkpoint:
    node_id = frame.node_id
    successor = frame.graph.successor(node_id, port)
    if successor is None:
        if not frames:
            return state.model_copy(
                update={
                    "status": "succeeded",
                    "result": output,
                    "frames": (
                        frame.model_copy(
                            update={"outputs": {**frame.outputs, node_id: output}}
                        ),
                    ),
                    "transitions": state.transitions + 1,
                }
            )
        if frame.call:
            return _complete(state, frames[-1], frames[:-1], output)
        results = (*frame.results, output)
        if frame.index + 1 < len(frame.items):
            child = frame.model_copy(
                update={
                    "node_id": frame.graph.start().id,
                    "index": frame.index + 1,
                    "outputs": {},
                    "results": results,
                }
            )
            return state.model_copy(
                update={
                    "frames": (*frames, child),
                    "transitions": state.transitions + 1,
                }
            )
        parent = frames[-1]
        return _complete(state, parent, frames[:-1], list(results))
    updated = frame.model_copy(
        update={
            "node_id": successor,
            "outputs": {**frame.outputs, node_id: output},
        }
    )
    return state.model_copy(
        update={
            "frames": (*frames, updated),
            "transitions": state.transitions + 1,
        }
    )
