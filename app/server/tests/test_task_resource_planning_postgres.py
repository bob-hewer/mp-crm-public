"""Verify undated placement, contact WiP concurrency and confirmed future release."""

from __future__ import annotations

import asyncio
from http import HTTPStatus
from typing import TYPE_CHECKING

import pytest

from tests.test_access_postgres import setup_access_scenario
from tests.test_auth_postgres import run_http_scenario
from tests.test_task_deadline_postgres import TaskTestRecords
from tests.test_task_distribution_postgres import create_test_board

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness
pytestmark = pytest.mark.integration
ROOT = "/api/task-planning"


def test_wip_last_place_and_unlinked_contact_performers() -> None:  # noqa: PLR0915
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:  # noqa: PLR0915
        case = await setup_access_scenario(client, harness)
        headers = case.admin_headers
        records = TaskTestRecords(client, headers)
        listing = await records.create("TaskList", name="Music", bookingEnabled=True)
        board, stage = await create_test_board(client, headers, listing)
        url = f"{ROOT}/lists/{listing}/boards"
        data = (await client.get(url, headers=headers)).json()
        config = data["boards"][0]
        config["calendarDurationMinutes"] = 45
        config["allowedTypeIds"] = ["task", "meeting"]
        for s in config["stages"]:
            if s["id"] == stage:
                s["countsTowardWip"] = True
        changed = await client.put(
            url,
            headers=headers,
            json={"expectedRevision": data["revision"], "boards": [config]},
        )
        assert changed.status_code == HTTPStatus.OK, changed.text
        contact = await records.create("Contact", name="Alex")
        sections = (await client.get(f"{ROOT}/resources", headers=headers)).json()[
            "sections"
        ]
        section = next(s["id"] for s in sections if s["kind"] == "person")
        performer = await records.create(
            "Performer", name="Lead", section=section, contact=contact, wipLimit=1
        )
        role = await records.create(
            "Performer", name="Keys", section=section, contact=contact
        )
        tasks = [
            await records.create("Task", name=n, lists=[listing]) for n in ("A", "B")
        ]

        async def assign(task: str, target: str) -> dict[str, object]:
            url = f"{ROOT}/tasks/{task}/resources"
            current = (await client.get(url, headers=headers)).json()
            response = await client.put(
                url,
                headers=headers,
                json={k: current[k] for k in ("expectedVersion", "modelRevision")}
                | {"targetIds": [target]},
            )
            assert response.status_code == HTTPStatus.OK, response.text
            assert response.json()["targetIds"] == [target]
            return response.json()

        for task, target in zip(tasks, (performer, role), strict=True):
            await assign(task, target)

        async def place(task: str, kind: str) -> httpx.Response:
            row = await records.get("Task", task)
            return await client.post(
                f"/api/records/Task/{task}/distribute",
                headers=headers,
                json={
                    "expectedVersion": row["version"],
                    "modelRevision": row["modelRevision"],
                    "typeId": kind,
                    "listId": listing,
                    "boardId": board,
                    "stageId": stage,
                },
            )

        raced = await asyncio.gather(*(place(t, "task") for t in tasks))
        assert sorted(r.status_code for r in raced) == [
            HTTPStatus.OK,
            HTTPStatus.CONFLICT,
        ], [(r.status_code, r.text) for r in raced]
        loser = next(
            t
            for t, r in zip(tasks, raced, strict=True)
            if r.status_code == HTTPStatus.CONFLICT
        )
        preview = await client.post(
            f"{ROOT}/tasks/{loser}/wip-preview",
            headers=headers,
            json={"boardId": board, "stageId": stage, "typeId": "task"},
        )
        assert preview.status_code == HTTPStatus.OK, preview.text
        assert preview.json()["allowed"] is False
        placed = await place(loser, "meeting")
        assert placed.status_code == HTTPStatus.OK, placed.text
        backlog = await client.post(
            f"{ROOT}/resource-backlog",
            headers=headers,
            json={"targetIds": [role, performer]},
        )
        assert backlog.status_code == HTTPStatus.OK, backlog.text
        assert [r["id"] for r in backlog.json()["tasks"]] == [loser]

        assert (
            backlog.json()["tasks"][0]["minutes"] == config["calendarDurationMinutes"]
        )
        assert backlog.json()["tasks"][0]["listName"] == "Music"

        rooms = next(s["id"] for s in sections if s["kind"] == "place")
        studios = [
            await records.create("PlanningResource", name=n, section=rooms)
            for n in ("Studio 1", "Studio 2")
        ]

        async def queue(i: str) -> list[str]:
            answer = await client.post(
                f"{ROOT}/resource-backlog", headers=headers, json={"targetIds": [i]}
            )
            assert answer.status_code == HTTPStatus.OK, answer.text
            return [r["id"] for r in answer.json()["tasks"]]

        assert await queue(studios[0]) == [loser]
        assert await queue(studios[1]) == [loser]
        model = (await client.get(f"{ROOT}/resources", headers=headers)).json()[
            "modelRevisions"
        ]
        when = {"startAt": "2031-04-15T09:00:00Z", "endAt": "2031-04-15T10:00:00Z"}
        session = await client.post(
            f"{ROOT}/reservations",
            headers=headers,
            json={
                **when,
                "standalone": False,
                "title": "Studio session",
                "taskId": loser,
                "modelRevisions": model,
                "expectedVersions": {
                    loser: (await records.get("Task", loser))["version"],
                    studios[0]: (await records.get("PlanningResource", studios[0]))[
                        "version"
                    ],
                },
                "allocations": [{**when, "targetId": studios[0], "quantity": 1}],
            },
        )
        assert session.status_code == HTTPStatus.OK, session.text
        assert not await queue(studios[0])
        assert not await queue(studios[1])
        result = session.json()
        released = await client.request(
            "DELETE",
            f"{ROOT}/reservations/{result['id']}",
            headers=headers,
            json={
                "expectedVersions": result["expectedVersions"],
                "modelRevisions": model,
            },
        )
        assert released.status_code == HTTPStatus.OK, released.text
        assert await queue(studios[1]) == [loser]

    run_http_scenario(scenario)


def test_completion_prompts_and_releases_future_time_atomically() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        headers = case.admin_headers
        records = TaskTestRecords(client, headers)
        section = await records.create("ResourceSection", name="Stage", kind="place")
        target = await records.create("PlanningResource", name="A", section=section)
        catalog = (await client.get(f"{ROOT}/resources", headers=headers)).json()
        start, end = "2036-02-02T09:00:00Z", "2036-02-02T11:00:00Z"
        payload = {
            "standalone": False,
            "newTask": {"name": "Record jazz"},
            "title": "Jazz",
            "startAt": start,
            "endAt": end,
            "allocations": [
                {"targetId": target, "startAt": start, "endAt": end, "quantity": 1}
            ],
            "modelRevisions": catalog["modelRevisions"],
            "expectedVersions": {
                target: (await records.get("PlanningResource", target))["version"]
            },
        }
        booking = await client.post(
            f"{ROOT}/reservations", headers=headers, json=payload
        )
        assert booking.status_code == HTTPStatus.OK, booking.text
        task = booking.json()["taskId"]
        current = await records.get("Task", task)
        patch = {
            "modelRevision": current["modelRevision"],
            "expectedVersion": current["version"],
            "values": {"completed": True},
        }
        denied = await client.patch(
            f"/api/records/Task/{task}", headers=headers, json=patch
        )
        assert denied.status_code == HTTPStatus.CONFLICT, denied.text
        assert denied.json()["error"]["code"] == "FUTURE_RESERVATIONS"
        assert (await records.get("Task", task))["version"] == current["version"]
        done = await client.patch(
            f"/api/records/Task/{task}",
            headers=headers,
            json={**patch, "releaseFutureReservations": True},
        )
        assert done.status_code == HTTPStatus.OK, done.text
        assert done.json()["values"]["completed"] is True
        slots = await client.post(
            f"{ROOT}/resource-calendar/query",
            headers=headers,
            json={"targetIds": [target], "startAt": start, "endAt": end},
        )
        assert slots.json()["slots"] == []

    run_http_scenario(scenario)
