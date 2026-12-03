"""Nested calls transfer arguments, preserve the actor and return a child result."""

from __future__ import annotations

from itertools import pairwise
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest

from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.core.workflows.human import WorkflowHumanTasks
from mp_crm.records.errors import ValueValidationError
from mp_crm.workers.host import WorkerHost
from tests.test_identity_postgres import run_identity_scenario
from tests.test_workflow_human_postgres import prepare
from tests.test_workflow_runtime_postgres import finish

if TYPE_CHECKING:
    from pydantic import JsonValue

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def graph(*steps: dict[str, object]) -> dict[str, object]:
    nodes = [{"id": "start", "label": "Start", "kind": "trigger"}, *steps]
    return {
        "nodes": nodes,
        "edges": [
            {"source": left["id"], "target": right["id"]}
            for left, right in pairwise(nodes)
        ],
    }


@pytest.mark.parametrize("mode", ["context", "inputs"])
def test_worker_calls_published_workflow(mode: str) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        user = await harness.bootstrap()
        admin = await harness.container.get(WorkflowAdministration)
        executions = await harness.container.get(WorkflowExecutions)
        child, parent = uuid4(), uuid4()
        trigger = (
            {"kind": "action"}
            if mode == "context"
            else {
                "kind": "subworkflow",
                "config": {"inputs": [{"name": "payload", "kind": "object"}]},
            }
        )
        key = "source" if mode == "context" else "payload"
        await admin.save(
            user.id,
            child,
            0,
            "Child",
            {
                "name": "Child",
                "trigger": trigger,
                "graph": graph(
                    {
                        "id": "end",
                        "kind": "end",
                        "label": "Result",
                        "config": {"result": {"$ref": f"input.{key}"}},
                    }
                ),
            },
        )
        await admin.publish(user.id, child, 1)
        candidates = await admin.list(user.id)
        candidate = next(entry for entry in candidates if entry["id"] == str(child))
        published_trigger = candidate["publishedTrigger"]
        assert isinstance(published_trigger, dict)
        assert published_trigger["kind"] == trigger["kind"]
        if mode == "inputs":
            with pytest.raises(
                ValueValidationError, match="requires an Action trigger"
            ):
                await executions.invoke(user.id, child, "standalone", {})
        await admin.save(
            user.id,
            parent,
            0,
            "Parent",
            {
                "name": "Parent",
                "trigger": {"kind": "action"},
                "graph": graph(
                    {
                        "id": "child",
                        "kind": "call",
                        "label": "Call",
                        "config": {
                            "workflowId": str(child),
                            "mode": mode,
                            "inputs": [
                                {"key": "payload", "value": {"$ref": "input.source"}}
                            ],
                        },
                    },
                    {
                        "id": "end",
                        "kind": "end",
                        "label": "Return",
                        "config": {"result": {"$ref": "steps.child"}},
                    },
                ),
            },
        )
        await admin.publish(user.id, parent, 1)
        expected: JsonValue = {"songs": ["one", "two"]}
        run = await executions.invoke(
            user.id, parent, "subworkflow-test", {"source": expected}
        )
        await finish(await harness.container.get(WorkerHost))
        result = await executions.get(user.id, run.id)
        assert result["status"] == "succeeded"
        assert result["result"] == expected

    run_identity_scenario(scenario)


def test_terminal_inline_child_resumes_pinned_parent_after_republication() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, _, _ = await prepare(harness)
        service = await harness.container.get(WorkflowAdministration)
        tasks = await harness.container.get(WorkflowHumanTasks)
        runs = await harness.container.get(WorkflowExecutions)
        worker = await harness.container.get(WorkerHost)
        child, parent = uuid4(), uuid4()
        form: dict[str, object] = {
            "id": "form",
            "kind": "form",
            "label": "Answer",
            "config": {
                "title": "Answer",
                "assigneeId": str(admin),
                "delivery": "inline",
                "fields": [{"key": "answer", "label": "Answer", "kind": "short_text"}],
            },
        }
        definition: dict[str, object] = {
            "name": "Child",
            "trigger": {"kind": "subworkflow"},
            "graph": graph(form),
        }
        await service.save(admin, child, 0, "Child", definition)
        published = await service.publish(admin, child, 1)
        await service.save(
            admin,
            parent,
            0,
            "Parent",
            {
                "name": "Parent",
                "trigger": {"kind": "action"},
                "graph": graph(
                    {
                        "id": "child",
                        "kind": "call",
                        "label": "Call",
                        "config": {"workflowId": str(child), "mode": "inputs"},
                    },
                    {
                        "id": "end",
                        "kind": "end",
                        "label": "Return",
                        "config": {"result": {"$ref": "steps.child.answer"}},
                    },
                ),
            },
        )
        await service.publish(admin, parent, 1)
        run = await runs.invoke(admin, parent, "inline-child", {})
        await finish(worker)
        (form_wait,) = await tasks.inline_pending(admin)
        changed: dict[str, object] = {
            **definition,
            "graph": graph({"id": "different", "kind": "end", "label": "Changed"}),
        }
        revision = int(str(published["revision"]))
        await service.save(admin, child, revision, "Child", changed)
        await service.publish(admin, child, revision + 1)
        await tasks.resolve(admin, form_wait.id, {"answer": "durable"})
        await finish(worker)
        result = await runs.get(admin, run.id)
        assert result["status"] == "succeeded"
        assert result["result"] == "durable"

    run_identity_scenario(scenario)
