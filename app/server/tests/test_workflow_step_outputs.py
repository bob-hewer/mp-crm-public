"""Step history survives foreach frame resets and completion of nested bodies."""

from __future__ import annotations

import asyncio
from dataclasses import replace
from datetime import UTC, datetime
from typing import TYPE_CHECKING
from unittest.mock import AsyncMock, Mock
from uuid import UUID, uuid4

import pytest

from mp_crm.core.execution.context import ExecutionContext, execution_context
from mp_crm.core.workflows.definition import Edge, Graph, Node
from mp_crm.core.workflows.execution_models import WorkflowRun
from mp_crm.core.workflows.machine import (
    Checkpoint,
    EffectResult,
    advance,
    current_node,
)
from mp_crm.core.workflows.record_effects import WorkflowRecordEffects
from mp_crm.workers.workflow import WorkflowStepHandler, WorkflowStepPorts

if TYPE_CHECKING:
    from pydantic import JsonValue

    from mp_crm.core.workflows.execution_models import CompletedTransition


def loop(body: Graph, count: int, key: str = "each") -> Graph:
    return Graph(
        nodes=(
            Node(id="start", kind="trigger", label="Start"),
            Node(
                id=key,
                kind="foreach",
                label="Each",
                config={"items": [str(UUID(int=index + 1)) for index in range(count)]},
                body=body,
            ),
        ),
        edges=(Edge(source="start", target=key),),
    )


def body(last: Node) -> Graph:
    return Graph(
        nodes=(Node(id="start", kind="trigger", label="Start"), last),
        edges=(Edge(source="start", target=last.id),),
    )


def at_last(graph: Graph, index: int = 0) -> Checkpoint:
    state = Checkpoint.begin(graph, {"name": "Анна"})
    while current_node(state).id != "last" or state.frames[-1].index != index:
        effect = (
            EffectResult(output={"previous": True})
            if current_node(state).kind == "update"
            else None
        )
        state = advance(state, effect)
    return state


async def execute_step(
    state: Checkpoint, effect_output: JsonValue = None
) -> tuple[Checkpoint, JsonValue]:
    actor, job = uuid4(), uuid4()
    run = WorkflowRun(
        uuid4(),
        uuid4(),
        uuid4(),
        actor,
        1,
        state,
        job,
        "running",
        "request",
        datetime.now(UTC),
        None,
        "create",
    )
    captured: list[tuple[Checkpoint, JsonValue]] = []

    async def persist(
        original: WorkflowRun,
        checkpoint: Checkpoint,
        output: JsonValue = None,
        following: tuple[CompletedTransition, ...] = (),
    ) -> WorkflowRun:
        captured.append((checkpoint, output))
        return replace(
            original,
            checkpoint=checkpoint,
            revision=original.revision + 1 + len(following),
        )

    repository = Mock()
    repository.get = AsyncMock(return_value=run)
    repository.checkpoint = AsyncMock(side_effect=persist)
    effects = Mock(spec_set=WorkflowRecordEffects)
    effects.execute.return_value = effect_output
    scheduler = Mock()
    scheduler.enqueue = AsyncMock()
    handler = WorkflowStepHandler(
        WorkflowStepPorts(
            repository, effects, scheduler, Mock(), Mock(), Mock(), Mock(), Mock()
        )
    )
    context = ExecutionContext(actor, actor, uuid4(), job, origin="worker")
    with execution_context(context):
        await handler.execute(context, {"runId": str(run.id), "revision": run.revision})
    assert len(captured) == 1
    return captured[0]


@pytest.mark.parametrize(
    ("count", "index", "nested"),
    [(1, 0, False), (2, 0, False), (2, 1, False), (1, 0, True)],
)
def test_terminal_effect_keeps_its_history_output_when_loop_frames_change(
    count: int, index: int, *, nested: bool
) -> None:
    graph = loop(
        body(
            Node(
                id="last",
                kind="update",
                label="Update",
                config={
                    "objectKey": "Contact",
                    "recordId": {"$expr": "item"},
                    "values": {"firstName": {"$expr": 'input.name + " Тест"'}},
                },
            )
        ),
        count,
    )
    if nested:
        graph = loop(graph, 1, "outer")
    state = at_last(graph, index)
    updated: JsonValue = {
        "id": str(UUID(int=index + 1)),
        "objectKey": "Contact",
        "version": 2,
        "values": {"firstName": "Анна Тест"},
    }
    checkpoint, output = asyncio.run(execute_step(state, updated))
    assert output == updated
    assert checkpoint.status == "succeeded"
    assert len(checkpoint.frames) == 1


@pytest.mark.parametrize("ready", [False, True])
def test_terminal_condition_keeps_false_or_true_after_loop_completion(
    *, ready: bool
) -> None:
    graph = loop(
        body(
            Node(
                id="last",
                kind="condition",
                label="Choice",
                config={"operator": "equals", "left": ready, "right": True},
            )
        ),
        1,
    )
    checkpoint, output = asyncio.run(execute_step(at_last(graph)))
    assert output is ready
    assert checkpoint.result == [ready]


def test_empty_terminal_foreach_keeps_empty_output_after_nested_completion() -> None:
    graph = loop(
        body(
            Node(
                id="last",
                kind="foreach",
                label="Empty",
                config={"items": []},
                body=Graph(
                    nodes=(Node(id="start", kind="trigger", label="Start"),), edges=()
                ),
            )
        ),
        1,
    )
    checkpoint, output = asyncio.run(execute_step(at_last(graph)))
    assert output == []
    assert checkpoint.result == [[]]


def test_terminal_trigger_keeps_its_input_after_loop_completion() -> None:
    graph = loop(
        Graph(nodes=(Node(id="last", kind="trigger", label="Start"),), edges=()), 1
    )
    checkpoint, output = asyncio.run(execute_step(at_last(graph)))
    assert output == {"name": "Анна"}
    assert checkpoint.result == [{"name": "Анна"}]
