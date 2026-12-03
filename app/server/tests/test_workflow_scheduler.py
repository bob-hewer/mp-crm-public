"""Recipient admission uses the same pinned value types as the HTTP step."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from typing import TYPE_CHECKING
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest

from mp_crm.core.execution.context import ExecutionContext
from mp_crm.core.execution.models import EnqueueResult, JobRecord
from mp_crm.core.execution.routing import recipient_key
from mp_crm.core.workflows.definition import Edge, Graph, Node
from mp_crm.core.workflows.execution_models import WorkflowRun
from mp_crm.core.workflows.http_models import HTTP_WORKFLOW_HANDLER
from mp_crm.core.workflows.machine import Checkpoint, advance, arguments, current_node
from mp_crm.core.workflows.scheduler import WorkflowStepScheduler
from mp_crm.core.workflows.value_types import ValueType, encode_type

if TYPE_CHECKING:
    from pydantic import JsonValue

    from mp_crm.core.execution.models import JobRequest


async def scheduled(state: Checkpoint) -> JobRequest:
    actor = uuid4()
    context = ExecutionContext(actor, actor, uuid4(), origin="workflow")
    run = WorkflowRun(
        uuid4(),
        uuid4(),
        uuid4(),
        actor,
        1,
        state,
        None,
        "running",
        "request",
        datetime.now(UTC),
        None,
    )
    requests: list[JobRequest] = []

    async def enqueue(request: JobRequest) -> EnqueueResult:
        requests.append(request)
        now = datetime.now(UTC)
        return EnqueueResult(
            JobRecord(
                uuid4(),
                request.handler,
                "queued",
                1,
                0,
                3,
                15,
                now,
                now,
                None,
                None,
                request.context,
                "{}",
            ),
            created=True,
        )

    queue = Mock(enqueue=AsyncMock(side_effect=enqueue))
    repository = Mock(attach_job=AsyncMock())
    await WorkflowStepScheduler(queue, repository).enqueue(run, context)
    assert len(requests) == 1
    assert requests[0].handler == HTTP_WORKFLOW_HANDLER
    return requests[0]


def http_checkpoint(
    config: dict[str, JsonValue], *, nested: bool = False
) -> Checkpoint:
    graph = Graph(
        nodes=(
            Node(id="start", kind="trigger", label="Start"),
            Node(id="http", kind="http", label="HTTP", config=config),
        ),
        edges=(Edge(source="start", target="http"),),
    )
    if nested:
        graph = Graph(
            nodes=(
                Node(id="start", kind="trigger", label="Start"),
                Node(
                    id="loop",
                    kind="foreach",
                    label="Loop",
                    config={"items": [1]},
                    body=graph,
                ),
            ),
            edges=(Edge(source="start", target="loop"),),
        )
    sources: dict[str, JsonValue] = {
        "trigger.first": encode_type(ValueType("decimal", precision=1)),
        "trigger.second": encode_type(ValueType("decimal", precision=2)),
    }
    state = Checkpoint.begin(
        graph,
        {"record": {"values": {"first": "1.0", "second": "1.00"}}},
        value_bindings={
            "loop/http" if nested else "http": {
                "sources": sources,
                "targets": {"url": encode_type(ValueType("url"))},
            },
        },
    )
    while current_node(state).kind != "http":
        state = advance(state)
    return state


@pytest.mark.parametrize("nested", [False, True])
def test_http_recipient_uses_pinned_decimal_comparison(*, nested: bool) -> None:
    state = http_checkpoint(
        {
            "url": {
                "$expr": "trigger.first == trigger.second ? 'https://equal.test/hook' : 'https://different.test/hook'"
            }
        },
        nested=nested,
    )
    assert arguments(state)["url"] == "https://equal.test/hook"
    request = asyncio.run(scheduled(state))
    assert request.recipient_key == recipient_key("https://equal.test/hook")


def test_http_recipient_does_not_resolve_unrelated_arguments() -> None:
    state = http_checkpoint(
        {"url": "https://equal.test/hook", "body": {"$ref": "input.missing"}}
    )
    request = asyncio.run(scheduled(state))
    assert request.recipient_key == recipient_key("https://equal.test/hook")


@pytest.mark.parametrize(
    "url",
    [
        {"$ref": "input.missing"},
        {"$expr": "1 / 0"},
        "https://[invalid",
    ],
)
def test_invalid_url_does_not_fail_the_preceding_step(url: JsonValue) -> None:
    request = asyncio.run(scheduled(http_checkpoint({"url": url})))
    assert request.recipient_key is None


def test_invalid_pinned_value_is_deferred_to_the_http_worker() -> None:
    state = http_checkpoint(
        {"url": {"$template": "https://equal.test/{{ trigger.first }}"}}
    )
    state = state.model_copy(
        update={"inputs": {"record": {"values": {"first": "not-a-decimal"}}}}
    )
    request = asyncio.run(scheduled(state))
    assert request.recipient_key is None
