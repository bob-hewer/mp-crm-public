"""Calendar scheduling shares Task's ordinary fields and mutation fences."""

from __future__ import annotations

import asyncio
from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest

from tests.test_access_postgres import setup_access_scenario
from tests.test_auth_postgres import run_http_scenario
from tests.test_task_deadline_postgres import TaskTestRecords

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
HALF_HOUR = 1800
DAY = 86400


def test_task_calendar_inline_changes_and_all_day_moves_preserve_deadline() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        records = TaskTestRecords(client, case.admin_headers)
        due = "2027-04-01T12:00:00Z"
        task = await records.create("Task", name="Check calendar", dueAt=due)
        await records.patch("Task", task, startAt="2027-03-27T09:00:00Z")
        row = await records.get("Task", task)
        values = cast("dict[str, object]", row["values"])
        assert values["scheduledEndAt"] == "2027-03-27T09:30:00Z"
        assert values["duration"] == HALF_HOUR
        await records.patch("Task", task, allDay=True)

        async def move(start: str, end: str, *, all_day: bool) -> dict[str, object]:
            current = await records.get("Task", task)
            response = await client.post(
                f"/api/views/Task/calendar/{task}/reschedule",
                headers=case.admin_headers,
                json={
                    "expectedVersion": current["version"],
                    "modelRevision": current["modelRevision"],
                    "start": start,
                    "endExclusive": end,
                    "allDay": all_day,
                    "timeZone": "Europe/Berlin",
                },
            )
            assert response.status_code == HTTPStatus.OK, response.text
            return cast("dict[str, object]", response.json()["values"])

        all_day = await move(
            "2027-03-28T00:00:00+01:00", "2027-03-29T00:00:00+02:00", all_day=True
        )
        assert all_day["allDay"] is True
        assert all_day["duration"] == DAY
        assert all_day["dueAt"] == due
        timed = await move(
            "2027-03-28T10:00:00+02:00", "2027-03-28T10:30:00+02:00", all_day=False
        )
        assert timed["allDay"] is False
        assert timed["duration"] == HALF_HOUR
        assert timed["dueAt"] == due

    run_http_scenario(scenario)


def test_concurrent_calendar_drops_cannot_double_book_board_resource() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        headers = case.admin_headers
        records = TaskTestRecords(client, headers)
        section = await records.create("ResourceSection", name="Rooms", kind="place")
        room = await records.create(
            "PlanningResource", name="Studio", section=section, capacity=1
        )
        owner = await records.create("TaskList", name="Production")
        board = str(uuid4())
        config = await client.put(
            f"/api/task-planning/lists/{owner}/boards",
            headers=headers,
            json={
                "expectedRevision": 0,
                "listResourceIds": [room],
                "boards": [
                    {
                        "id": board,
                        "key": "sessions",
                        "name": "Sessions",
                        "allowedTypeIds": ["task"],
                        "autoResourceIds": [room],
                    }
                ],
            },
        )
        assert config.is_success, config.text
        tasks: list[str] = []
        for name in ("First", "Second"):
            task = await records.create("Task", name=name, lists=[owner])
            row = await records.get("Task", task)
            placed = await client.post(
                f"/api/records/Task/{task}/distribute",
                headers=headers,
                json={
                    "listId": owner,
                    "boardId": board,
                    "expectedVersion": row["version"],
                    "modelRevision": row["modelRevision"],
                },
            )
            assert placed.is_success, placed.text
            tasks.append(task)

        async def drop(task: str) -> httpx.Response:
            row = await records.get("Task", task)
            return await client.post(
                f"/api/views/Task/calendar/{task}/reschedule",
                headers=headers,
                json={
                    "expectedVersion": row["version"],
                    "modelRevision": row["modelRevision"],
                    "start": "2027-03-12T09:00:00Z",
                    "endExclusive": "2027-03-12T09:30:00Z",
                    "allDay": False,
                    "timeZone": "UTC",
                },
            )

        results = await asyncio.gather(*(drop(task) for task in tasks))
        assert sorted(result.status_code for result in results) == [
            HTTPStatus.OK,
            HTTPStatus.CONFLICT,
        ], [result.text for result in results]
        for task, result in zip(tasks, results, strict=True):
            row = await records.get("Task", task)
            assert (
                bool(cast("dict[str, object]", row["values"])["startAt"])
                == result.is_success
            )
            bookings = await client.get(
                f"/api/task-planning/tasks/{task}/reservations", headers=headers
            )
            assert len(bookings.json()["reservations"]) == int(result.is_success)

    run_http_scenario(scenario)
