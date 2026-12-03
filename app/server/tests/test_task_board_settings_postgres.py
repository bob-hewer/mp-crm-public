"""Persisted board and task-type rules are scoped to authorized lists."""

from __future__ import annotations

import asyncio
from http import HTTPStatus
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest

from mp_crm.core.access.models import Permission
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_task_deadline_postgres import TaskTestRecords

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_independent_types_and_board_graphs() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        headers = case.admin_headers
        records = TaskTestRecords(client, headers)
        list_id = await records.create("TaskList", name="Production")
        url = f"/api/task-planning/lists/{list_id}/boards"
        response = await client.get(url, headers=headers)
        assert response.status_code == HTTPStatus.OK, response.text
        catalog = response.json()
        assert {item["id"] for item in catalog["types"]} == {
            "task",
            "event",
            "meeting",
            "call",
            "milestone",
        }
        payload = {"expectedRevision": 0, "name": "Review", "copyFrom": "meeting"}
        copied = await client.put(
            "/api/task-planning/types/review", headers=headers, json=payload
        )
        assert copied.status_code == HTTPStatus.OK, copied.text
        modes = {"person": "none", "place": "none", "equipment": "none"}
        changed = await client.put(
            "/api/task-planning/types/meeting",
            headers=headers,
            json={"expectedRevision": 1, "name": "Meeting", "resourceModes": modes},
        )
        assert changed.is_success, changed.text
        by_id = {item["id"]: item for item in changed.json()["types"]}
        assert by_id["meeting"]["resourceModes"] != by_id["review"]["resourceModes"]
        boards = [
            {
                "id": str(uuid4()),
                "key": key,
                "name": key.title(),
                "allowedTypeIds": ["review"],
            }
            for key in ("production", "delivery")
        ]
        request = {"expectedRevision": 0, "boards": boards}
        result = await client.put(url, headers=headers, json=request)
        assert result.is_success, result.text
        first, second = result.json()["boards"]
        assert first["entryStageIds"] == [first["defaultStageId"]]
        assert first["defaultStageId"] != second["defaultStageId"]
        assert (await client.get(url, headers=headers)).json() == result.json()
        stale = await client.put(url, headers=headers, json=request)
        assert stale.status_code == HTTPStatus.CONFLICT, stale.text
        invalid = await client.put(
            url,
            headers=headers,
            json={
                "expectedRevision": 1,
                "boards": [{**first, "defaultStageId": second["defaultStageId"]}],
            },
        )
        assert (
            HTTPStatus.BAD_REQUEST
            <= invalid.status_code
            < HTTPStatus.INTERNAL_SERVER_ERROR
        )
        assert (await client.get(url, headers=headers)).json() == result.json()
        limited = await client.put(
            url,
            headers=headers,
            json={**request, "expectedRevision": 1, "listAllowedTypeIds": ["review"]},
        )
        assert limited.is_success, limited.text
        assert (await client.get(url, headers=headers)).json()[
            "listAllowedTypeIds"
        ] == ["review"]
        for invalid_change in (
            {"boards": [{**first, "allowedTypeIds": ["task"]}]},
            {"boards": [first], "listAllowedTypeIds": ["meeting"]},
            {"boards": [], "listAllowedTypeIds": ["unknown"]},
        ):
            rejected = await client.put(
                url, headers=headers, json={"expectedRevision": 2, **invalid_change}
            )
            assert rejected.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, (
                rejected.text
            )
        assert (await client.get(url, headers=headers)).json() == limited.json()
        unchanged = await client.put(
            url, headers=headers, json={"expectedRevision": 2, "boards": [first]}
        )
        assert unchanged.is_success, unchanged.text
        assert unchanged.json()["listAllowedTypeIds"] == ["review"]
        unrestricted = await client.put(
            url,
            headers=headers,
            json={"expectedRevision": 3, "boards": [first], "listAllowedTypeIds": None},
        )
        assert unrestricted.is_success, unrestricted.text
        assert unrestricted.json()["listAllowedTypeIds"] is None
        denied = await client.put(url, headers=case.member_headers, json=request)
        assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text

    run_http_scenario(scenario)


def test_board_publication_preserves_occupied_columns_and_validates_task_rules() -> (
    None
):
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        headers = case.admin_headers
        records = TaskTestRecords(client, headers)
        list_id = await records.create("TaskList", name="Planning")
        task_id = await records.create("Task", name="Record demo", lists=[list_id])
        url = f"/api/task-planning/lists/{list_id}/boards"
        draft = {
            "id": str(uuid4()),
            "key": "studio",
            "name": "Studio",
            "allowedTypeIds": ["task"],
        }
        response = await client.put(
            url, headers=headers, json={"expectedRevision": 0, "boards": [draft]}
        )
        assert response.is_success, response.text
        board = response.json()["boards"][0]
        stage = next(item for item in board["stages"] if item["role"] == "normal")
        stage["requiredFields"] = ["name"]
        board["entryStageIds"].append(stage["id"])
        with_rule = await client.put(
            url, headers=headers, json={"expectedRevision": 1, "boards": [board]}
        )
        assert with_rule.is_success, with_rule.text
        task = await records.get("Task", task_id)
        placed = await client.post(
            f"/api/records/Task/{task_id}/distribute",
            headers=headers,
            json={
                "listId": list_id,
                "boardId": board["id"],
                "stageId": stage["id"],
                "expectedVersion": task["version"],
                "modelRevision": records.revisions["Task"],
            },
        )
        assert placed.is_success, placed.text
        assert placed.json()["record"] is not None, placed.text
        trimmed = {
            **board,
            "entryStageIds": [board["defaultStageId"]],
            "stages": [s for s in board["stages"] if s["id"] != stage["id"]],
            "transitions": [
                t
                for t in board["transitions"]
                if stage["id"] not in (t["fromStageId"], t["toStageId"])
            ],
        }
        for rejected in ([], [trimmed], [{**board, "allowedTypeIds": ["event"]}]):
            attempt = await client.put(
                url, headers=headers, json={"expectedRevision": 2, "boards": rejected}
            )
            assert attempt.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, attempt.text
            assert (await client.get(url, headers=headers)).json() == with_rule.json()
        stage["requiredFields"] = ["nonexistent"]
        invalid = await client.put(
            url, headers=headers, json={"expectedRevision": 2, "boards": [board]}
        )
        assert invalid.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, invalid.text

    run_http_scenario(scenario)


def test_concurrent_board_saves_and_private_list_access() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        headers = case.admin_headers
        records = TaskTestRecords(client, headers)
        list_id = await records.create("TaskList", name="Private", isPrivate=True)
        url = f"/api/task-planning/lists/{list_id}/boards"

        async def save(name: str) -> httpx.Response:
            return await client.put(
                url,
                headers=headers,
                json={
                    "expectedRevision": 0,
                    "boards": [
                        {
                            "id": str(uuid4()),
                            "name": name,
                            "key": name,
                            "allowedTypeIds": ["task"],
                        }
                    ],
                },
            )

        responses = await asyncio.gather(save("recording"), save("mixing"))
        assert sorted(r.status_code for r in responses) == [
            HTTPStatus.OK,
            HTTPStatus.CONFLICT,
        ]
        await permission_rules(
            harness,
            case,
            Permission("Task", "read", "all"),
            Permission("TaskList", "read", "all"),
        )
        await assign_test_role(harness, case)
        hidden = await client.get(url, headers=case.member_headers)
        assert hidden.status_code == HTTPStatus.NOT_FOUND, hidden.text
        shared_id = await records.create("TaskList", name="Shared")
        public_url = f"/api/task-planning/lists/{shared_id}/boards"
        draft = {
            "id": str(uuid4()),
            "name": "Board",
            "key": "board",
            "allowedTypeIds": ["task"],
        }
        saved = await client.put(
            public_url, headers=headers, json={"expectedRevision": 0, "boards": [draft]}
        )
        assert saved.is_success, saved.text
        board = saved.json()["boards"][0]
        board["stages"][0]["effects"] = [
            {"kind": "set", "field": "priority", "value": "normal"}
        ]
        published = await client.put(
            public_url, headers=headers, json={"expectedRevision": 1, "boards": [board]}
        )
        assert published.is_success, published.text
        public = await client.get(public_url, headers=case.member_headers)
        assert public.is_success, public.text
        assert public.json()["canConfigure"] is False
        assert public.json()["boards"][0]["stages"][0]["effects"] == []

    run_http_scenario(scenario)


def test_checkbox_completes_and_reopens_through_board_rules() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        headers = case.admin_headers
        records = TaskTestRecords(client, headers)
        list_id = await records.create("TaskList", name="Tracking")
        task_id = await records.create("Task", name="Review", lists=[list_id])
        url = f"/api/task-planning/lists/{list_id}/boards"
        base = await client.put(
            url,
            headers=headers,
            json={
                "expectedRevision": 0,
                "boards": [
                    {
                        "id": str(uuid4()),
                        "key": "default",
                        "name": "Board",
                        "allowedTypeIds": ["task"],
                    }
                ],
            },
        )
        assert base.is_success, base.text
        board = base.json()["boards"][0]
        progress = next(s for s in board["stages"] if s["role"] == "normal")
        success = next(s for s in board["stages"] if s["role"] == "success")
        success["requiredFields"] = ["priority"]
        board["entryStageIds"].append(progress["id"])
        configured = await client.put(
            url, headers=headers, json={"expectedRevision": 1, "boards": [board]}
        )
        assert configured.is_success, configured.text
        task = await records.get("Task", task_id)
        placed = await client.post(
            f"/api/records/Task/{task_id}/distribute",
            headers=headers,
            json={
                "listId": list_id,
                "boardId": board["id"],
                "stageId": progress["id"],
                "expectedVersion": task["version"],
                "modelRevision": records.revisions["Task"],
            },
        )
        assert placed.is_success, placed.text
        version = placed.json()["record"]["version"]
        patch = {
            "modelRevision": records.revisions["Task"],
            "expectedVersion": version,
            "values": {"completed": True},
        }
        path = f"/api/records/Task/{task_id}"
        invalid = await client.patch(
            path, headers=headers, json={**patch, "values": {"completed": "false"}}
        )
        assert invalid.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, invalid.text
        blocked = await client.patch(path, headers=headers, json=patch)
        assert blocked.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, blocked.text
        unchanged = await records.get("Task", task_id)
        assert unchanged["version"] == version
        await records.patch("Task", task_id, completed=True, priority="high")
        done = await client.get(path, headers=headers)
        assert done.json()["values"]["stageId"] == success["id"]
        await records.patch("Task", task_id, completed=False)
        reopened = await client.get(path, headers=headers)
        assert reopened.json()["values"]["stageId"] == progress["id"]
        assert reopened.json()["values"]["completedAt"] is None
        await permission_rules(
            harness,
            case,
            Permission("Task", "read", "all"),
            Permission("Task", "update", "all"),
            Permission("TaskList", "read", "all"),
            Permission("Task", "read", "denied", "priority"),
        )
        await assign_test_role(harness, case)
        denied = await client.patch(
            path,
            headers=case.member_headers,
            json={
                **patch,
                "expectedVersion": reopened.json()["version"],
            },
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text
        assert (await records.get("Task", task_id))["version"] == reopened.json()[
            "version"
        ]

    run_http_scenario(scenario)


def test_creation_routes_parent_and_child_to_their_configured_boards() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        headers = case.admin_headers
        records = TaskTestRecords(client, headers)
        owner = await records.create("TaskList", name="Production")
        url = f"/api/task-planning/lists/{owner}/boards"
        assert (await client.get(url, headers=headers)).json()[
            "autoScheduleParents"
        ] is False
        stages = str(uuid4())
        studio = str(uuid4())
        section = await records.create("ResourceSection", name="Rooms", kind="place")
        room = await records.create(
            "PlanningResource", name="Studio", section=section, capacity=1
        )
        drafts = [
            {
                "id": stages,
                "key": "stages",
                "name": "Stages",
                "allowedTypeIds": ["task"],
                "autoTypeIds": ["task"],
                "defaultChildTypeId": "event",
            },
            {
                "id": studio,
                "key": "studio",
                "name": "Studio",
                "allowedTypeIds": ["event"],
                "autoTypeIds": ["event"],
                "autoResourceIds": [room],
            },
        ]
        saved = await client.put(
            url,
            headers=headers,
            json={
                "expectedRevision": 0,
                "boards": drafts,
                "listDefaultChildTypeId": "meeting",
                "autoScheduleParents": True,
                "listResourceIds": [room],
            },
        )
        assert saved.is_success, saved.text
        assert (await client.get(url, headers=headers)).json() == saved.json()
        stage, recording = saved.json()["boards"]
        additional = next(s["id"] for s in recording["stages"] if s["role"] == "normal")
        recording["entryStageIds"].append(additional)
        changed = await client.put(
            url,
            headers=headers,
            json={"expectedRevision": 1, "boards": [stage, recording]},
        )
        assert changed.is_success, changed.text
        assert changed.json()["autoScheduleParents"] is True
        parent = await records.create("Task", name="Stage", lists=[owner])
        session = {
            "startAt": "2027-01-05T10:00:00Z",
            "scheduledEndAt": "2027-01-05T11:00:00Z",
        }
        child = await records.create("Task", name="Vocals", parent=parent, **session)
        bookings = await client.get(
            f"/api/task-planning/tasks/{child}/reservations", headers=headers
        )
        assert bookings.is_success, bookings.text
        assert [
            a["targetId"]
            for b in bookings.json()["reservations"]
            for a in b["allocations"]
        ] == [room]
        clash = await client.post(
            "/api/records/Task",
            headers=headers,
            json={
                "modelRevision": records.revisions["Task"],
                "values": {"name": "Concurrent session", "parent": parent, **session},
            },
        )
        assert clash.status_code == HTTPStatus.CONFLICT, clash.text
        assert clash.json()["error"]["code"] == "BOARD_BOOKING_CONFLICT"
        backlog = await records.create(
            "Task", name="Backlog", lists=[owner], boardId=None
        )
        fallback = await records.create("Task", name="List default", parent=backlog)
        manual = await records.create(
            "Task", name="Manual", parent=parent, typeId="meeting"
        )
        explicit = await records.create(
            "Task",
            name="Column",
            lists=[owner],
            boardId=studio,
            stageId=additional,
            typeId="event",
        )
        for task, board, expected_stage, kind in (
            (explicit, studio, additional, "event"),
            (parent, stages, stage["defaultStageId"], "task"),
            (child, studio, recording["defaultStageId"], "event"),
            (fallback, None, None, "meeting"),
            (manual, None, None, "meeting"),
        ):
            response = await client.get(f"/api/records/Task/{task}", headers=headers)
            values = response.json()["values"]
            assert (
                values.get("boardId"),
                values.get("stageId"),
                values.get("typeId"),
            ) == (board, expected_stage, kind)
        await permission_rules(
            harness,
            case,
            Permission("Task", "create", "all"),
            Permission("Task", "read", "all"),
            Permission("TaskList", "read", "all"),
            Permission("Task", "relate", "all"),
            Permission("TaskList", "update", "all"),
        )
        await assign_test_role(harness, case)
        member = TaskTestRecords(client, case.member_headers)
        owned = await member.create("Task", name="Create only", lists=[owner])
        read = await client.get(
            f"/api/records/Task/{owned}", headers=case.member_headers
        )
        assert read.json()["values"]["boardId"] == stages
        rejected = await client.put(
            url,
            headers=headers,
            json={
                "expectedRevision": 2,
                "boards": [
                    stage,
                    {
                        **recording,
                        "allowedTypeIds": ["task", "event"],
                        "autoTypeIds": ["task"],
                    },
                ],
            },
        )
        assert rejected.status_code == HTTPStatus.UNPROCESSABLE_ENTITY

    run_http_scenario(scenario)
