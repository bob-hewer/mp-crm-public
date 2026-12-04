"""Pinned board transitions resume after independent, versioned human replies."""

from __future__ import annotations

import asyncio
from http import HTTPStatus
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest

from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.core.workflows.record_effects import WorkflowRecordEffects
from tests.test_access_postgres import setup_access_scenario
from tests.test_auth_postgres import run_http_scenario
from tests.test_task_deadline_postgres import TaskTestRecords
from tests.test_workflow_runtime_postgres import finish

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness
pytestmark = pytest.mark.integration


def test_parallel_workflows_ask_for_changed_type_then_required_field() -> None:  # noqa: PLR0915 - one transactionally linked acceptance scenario
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:  # noqa: PLR0915 - follows one run across two waits
        case = await setup_access_scenario(client, harness)
        headers = case.admin_headers
        records = TaskTestRecords(client, headers)
        list_id = await records.create("TaskList", name="Planning")
        task_id = await records.create("Task", name="Review", lists=[list_id])
        url = f"/api/task-planning/lists/{list_id}/boards"
        board_id = str(uuid4())
        response = await client.put(
            url,
            headers=headers,
            json={
                "expectedRevision": 0,
                "boards": [
                    {
                        "id": board_id,
                        "key": "review",
                        "name": "Review",
                        "allowedTypeIds": ["task", "meeting"],
                    }
                ],
            },
        )
        assert response.is_success, response.text
        board = response.json()["boards"][0]
        stage = next(s for s in board["stages"] if s["id"] == board["defaultStageId"])
        move = {
            "listId": list_id,
            "boardId": board_id,
            "stageId": stage["id"],
            "typeId": "task",
        }
        definition: dict[str, object] = {
            "name": "Dispatch",
            "trigger": {"kind": "action"},
            "graph": {
                "nodes": [
                    {"id": "start", "kind": "trigger", "label": "Start"},
                    {
                        "id": "move",
                        "kind": "update",
                        "label": "Move",
                        "config": {
                            "objectKey": "Task",
                            "recordId": task_id,
                            "taskTransition": move,
                        },
                    },
                    {"id": "end", "kind": "end", "label": "End"},
                ],
                "edges": [
                    {"source": "start", "target": "move"},
                    {"source": "move", "target": "end"},
                ],
            },
        }
        admin = await harness.container.get(WorkflowAdministration)
        runs = await harness.container.get(WorkflowExecutions)
        workflow = uuid4()
        await admin.save(case.admin_id, workflow, 0, "Dispatch", definition)
        await admin.publish(case.admin_id, workflow, 1)
        board["allowedTypeIds"] = ["meeting"]
        stage["requiredFields"] = ["descriptionMarkdown"]
        response = await client.put(
            url, headers=headers, json={"expectedRevision": 1, "boards": [board]}
        )
        assert response.is_success, response.text
        run_a = await runs.invoke(case.admin_id, workflow, "first", {})
        run_b = await runs.invoke(case.admin_id, workflow, "second", {})
        await finish(harness.container)
        inbox = await client.get("/api/workflow-tasks", headers=headers)
        waits = {w["runId"]: w for w in inbox.json()["items"]}
        assert set(waits) == {str(run_a.id), str(run_b.id)}, await runs.get(
            case.admin_id, run_a.id
        )

        async def pending_count() -> object:
            effects = await harness.container.get(WorkflowRecordEffects)
            uow = await harness.container.get(IUnitOfWork)
            read = await uow.execute(
                lambda: effects.execute(
                    case.admin_id, "read", {"objectKey": "Task", "recordId": task_id}
                )
            )
            assert isinstance(read, dict)
            return read["workflowContext"]

        assert await pending_count() == {"pendingRequests": len(waits)}
        first = waits[str(run_a.id)]
        assert first["spec"]["fields"][0]["config"]["options"] == [
            {"key": "meeting", "label": "Встреча"}
        ]
        reply_url = f"/api/workflow-tasks/{first['id']}/resolve"
        reply = {"response": {"typeId": "meeting"}, "runRevision": first["runRevision"]}
        for _ in range(2):
            response = await client.post(reply_url, headers=headers, json=reply)
            assert response.is_success, response.text
        await finish(harness.container)
        inbox = await client.get("/api/workflow-tasks", headers=headers)
        assert any(w["runId"] == str(run_a.id) for w in inbox.json()["items"]), str(
            (await runs.get(case.admin_id, run_a.id))["steps"]
        )
        current = next(w for w in inbox.json()["items"] if w["runId"] == str(run_a.id))
        expected_revisions = {first["runRevision"], current["runRevision"]}
        deadline = asyncio.get_running_loop().time() + 5
        while True:
            notifications = await client.get("/api/notifications", headers=headers)
            assert notifications.is_success, notifications.text
            revisions = {
                n["payload"]["runRevision"]
                for n in notifications.json()["items"]
                if n["kind"] == "workflow_request"
                and n["payload"]["taskId"] == first["id"]
            }
            if (
                expected_revisions <= revisions
                or asyncio.get_running_loop().time() >= deadline
            ):
                break
            # The inbox exposes notifications once their PostgreSQL timestamp is due.
            await asyncio.sleep(0.05)
        assert revisions == expected_revisions
        assert current["id"] == first["id"]
        assert current["spec"]["fields"][0]["key"] == "descriptionMarkdown"
        assert current["spec"]["fields"][0]["labelObject"] == "Task"
        assert (
            await client.post(reply_url, headers=headers, json=reply)
        ).status_code == HTTPStatus.CONFLICT
        response = await client.post(
            reply_url,
            headers=headers,
            json={
                "response": {"descriptionMarkdown": "Ready"},
                "runRevision": current["runRevision"],
            },
        )
        assert response.is_success, response.text
        await finish(harness.container)
        duplicate = await client.post(
            reply_url,
            headers=headers,
            json={
                "response": {"descriptionMarkdown": "Ready"},
                "runRevision": current["runRevision"],
            },
        )
        assert duplicate.is_success, duplicate.text
        task = await client.get(f"/api/records/Task/{task_id}", headers=headers)
        assert task.json()["values"]["boardId"] == board_id, (
            task.text,
            await runs.get(case.admin_id, run_a.id),
        )
        assert task.json()["values"]["descriptionMarkdown"] == "Ready"
        assert task.json()["values"]["typeId"] == "meeting"
        inbox = await client.get("/api/workflow-tasks", headers=headers)
        assert await pending_count() == {"pendingRequests": 1}
        assert [w["runId"] for w in inbox.json()["items"]] == [str(run_b.id)]

    run_http_scenario(scenario)
