"""Board entry and its first required booking commit or fail as one action."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING

import pytest

from tests.test_access_postgres import setup_access_scenario
from tests.test_auth_postgres import run_http_scenario
from tests.test_booking_schedule_postgres import Sessions
from tests.test_task_distribution_postgres import create_test_board

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_scheduled_task_books_slot_and_changes_board_atomically() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        headers = case.admin_headers
        sessions = await Sessions.create(client, headers)
        records = sessions.records
        start, end = "2027-01-05T10:00:00Z", "2027-01-05T11:00:00Z"
        list_id = await records.create("TaskList", name="Bookings", bookingEnabled=True)
        board, stage = await create_test_board(client, headers, list_id)
        task = await records.create(
            "Task", name="Vocal", startAt=start, scheduledEndAt=end, lists=[list_id]
        )
        before = await records.get("Task", task)
        route = f"/api/records/Task/{task}/distribute"
        move = {
            "listId": list_id,
            "boardId": board,
            "stageId": stage,
            "typeId": "meeting",
            "expectedVersion": before["version"],
            "modelRevision": before["modelRevision"],
        }
        prompt = await client.post(route, headers=headers, json=move)
        assert prompt.is_success, prompt.text
        assert prompt.json()["bookingRequired"]
        assert (await records.get("Task", task))["version"] == before["version"]
        await sessions.reserve(5, 10, 11, None)
        booking = {
            "title": "Session",
            "standalone": False,
            "taskId": task,
            "startAt": start,
            "endAt": end,
            "expectedVersions": {
                sessions.room: sessions.room_version,
                task: before["version"],
            },
            "modelRevisions": sessions.revisions,
            "allocations": [
                {"targetId": sessions.room, "startAt": start, "endAt": end}
            ],
        }
        rejected = await client.post(
            route, headers=headers, json={**move, "reservation": booking}
        )
        assert rejected.status_code == HTTPStatus.CONFLICT, rejected.text
        assert (await records.get("Task", task))["version"] == before["version"]
        free = {"startAt": "2027-01-05T11:00:00Z", "endAt": "2027-01-05T12:00:00Z"}
        booking.update({**free, "allocations": [{"targetId": sessions.room, **free}]})
        saved = await client.post(
            route, headers=headers, json={**move, "reservation": booking}
        )
        assert saved.is_success, saved.text
        assert saved.json()["record"]["values"]["boardId"] == board
        assert saved.json()["record"]["values"]["scheduledEndAt"].startswith(
            "2027-01-05T12:00:00"
        )
        sessions_response = await client.get(
            f"/api/task-planning/tasks/{task}/reservations", headers=headers
        )
        assert len(sessions_response.json()["reservations"]) == 1

    run_http_scenario(scenario, timeout=120)
