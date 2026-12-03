"""Compound Task edits preserve the whole record while a workflow awaits input."""

from __future__ import annotations

from typing import TYPE_CHECKING
from unittest.mock import patch
from uuid import UUID, uuid4

import pytest

from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.workflows.record_effects import RecordStep, WorkflowRecordEffects
from mp_crm.core.workflows.record_outputs import WorkflowRecordOutputs
from mp_crm.core.workflows.task_effects import WorkflowTaskEffects
from mp_crm.core.workflows.task_moves import (
    WorkflowBoardMove,
    WorkflowTaskConflict,
    WorkflowTaskMoves,
)
from mp_crm.core.workflows.task_rescheduling import WorkflowTaskSchedules
from mp_crm.records.errors import RecordError
from tests.test_access_postgres import setup_access_scenario
from tests.test_auth_postgres import run_http_scenario
from tests.test_task_deadline_postgres import TaskTestRecords

if TYPE_CHECKING:
    import httpx
    from pydantic import JsonValue

    from mp_crm.records.models import RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_combined_task_wait_and_retry_preserve_schedule_and_assignment() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        records = TaskTestRecords(client, case.admin_headers)
        list_id = await records.create("TaskList", name="Workflow")
        task_id = await records.create(
            "Task",
            name="Review",
            lists=[list_id],
            startAt="2027-01-01T09:00:00Z",
            duration=1800,
        )
        boards_url = f"/api/task-planning/lists/{list_id}/boards"
        response = await client.put(
            boards_url,
            headers=case.admin_headers,
            json={
                "expectedRevision": 0,
                "boards": [
                    {
                        "id": str(uuid4()),
                        "key": "review",
                        "name": "Review",
                        "allowedTypeIds": ["task"],
                    }
                ],
            },
        )
        assert response.is_success, response.text
        board = response.json()["boards"][0]
        target = next(
            stage for stage in board["stages"] if stage["id"] == board["defaultStageId"]
        )
        target["requiredFields"] = ["descriptionMarkdown"]
        response = await client.put(
            boards_url,
            headers=case.admin_headers,
            json={"expectedRevision": 1, "boards": [board]},
        )
        assert response.is_success, response.text
        before = await records.get("Task", task_id)
        moves = await harness.container.get(WorkflowTaskMoves)
        adapter = WorkflowTaskEffects(
            moves,
            await harness.container.get(WorkflowTaskSchedules),
            await harness.container.get(WorkflowRecordEffects),
            await harness.container.get(WorkflowRecordOutputs),
        )
        uow = await harness.container.get(IUnitOfWork)
        step = RecordStep.model_validate(
            {
                "objectKey": "Task",
                "recordId": task_id,
                "expectedVersion": before["version"],
                "timeZone": "Europe/Moscow",
                "taskTransition": {
                    "listId": list_id,
                    "boardId": board["id"],
                    "stageId": target["id"],
                    "anySource": True,
                },
                "values": {
                    "startAt": "2027-01-02T09:00:00Z",
                    "duration": 3600,
                    "assignee": str(case.member_id),
                },
            }
        )
        waiting = await uow.execute(
            lambda: adapter.execute(case.admin_id, step, {}, "task-edit")
        )
        assert isinstance(waiting, WorkflowTaskConflict)
        assert waiting.spec.title_key == "workflowMoveConflictTitle"
        assert waiting.spec.fields[0].key == "descriptionMarkdown"
        assert await records.get("Task", task_id) == before

        # Even an unexpected conflict after preparation rolls back the schedule
        # instead of converting half an applied operation into a human wait.
        execute_move = moves.execute

        async def changed(  # noqa: PLR0913 - same explicit contract as the move adapter
            actor: UUID,
            task_id: UUID,
            move: WorkflowBoardMove,
            inputs: dict[str, JsonValue],
            reply: dict[str, JsonValue],
            *,
            time_zone: str = "UTC",
            expected_version: int | None = None,
            preview: bool = False,
        ) -> RecordResult | WorkflowTaskConflict:
            if preview:
                return await execute_move(
                    actor,
                    task_id,
                    move,
                    inputs,
                    reply,
                    time_zone=time_zone,
                    expected_version=expected_version,
                    preview=True,
                )
            return waiting

        with (
            patch.object(moves, "execute", side_effect=changed),
            pytest.raises(RecordError, match="changed after workflow preparation"),
        ):
            await uow.execute(
                lambda: adapter.execute(
                    case.admin_id, step, {"descriptionMarkdown": "Ready"}, "task-edit"
                )
            )
        assert await records.get("Task", task_id) == before

        result = await uow.execute(
            lambda: adapter.execute(
                case.admin_id, step, {"descriptionMarkdown": "Ready"}, "task-edit"
            )
        )
        assert isinstance(result, dict)
        values = result["values"]
        assert isinstance(values, dict)
        assert values["boardId"] == board["id"]
        assert values["stageId"] == target["id"]
        assert str(values["startAt"]).startswith("2027-01-02T09:00:00")
        assert values["duration"] == step.values["duration"]
        assert values["descriptionMarkdown"] == "Ready"
        assert values["assignee"] == str(case.member_id)
        relations = await harness.container.get(AuthorizedRelations)
        assert await uow.execute(
            lambda: relations.field_value(
                case.admin_id, "Task", UUID(task_id), "assignee"
            ),
            read=True,
        ) == str(case.member_id)

    run_http_scenario(scenario)
