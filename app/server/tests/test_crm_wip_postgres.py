"""Real PostgreSQL admission, rollback and shared Task/CRM contact capacity."""

from __future__ import annotations

import asyncio
from http import HTTPStatus
from typing import TYPE_CHECKING, cast

import pytest

from tests.test_access_postgres import setup_access_scenario
from tests.test_auth_postgres import run_http_scenario
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_pipelines import document
from tests.test_pipelines_postgres import OBJECT
from tests.test_task_deadline_postgres import TaskTestRecords
from tests.test_task_distribution_postgres import create_test_board

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


async def configure_pipeline(
    client: httpx.AsyncClient, harness: IdentityHarness, headers: dict[str, str]
) -> tuple[str, str]:
    source = document()
    cast("dict[str, object]", source["fields"])["owner"] = {"type": "relation"}
    source["relations"] = {
        "owner": {"kind": "many_to_one", "target": "User", "sourceField": "owner"}
    }
    source["access"] = {"ownerField": "owner"}
    await apply_test_definitions(harness, [source])
    url = f"/api/pipelines/{OBJECT}"
    response = await client.post(f"{url}/activate", headers=headers, json={})
    assert response.status_code == HTTPStatus.OK, response.text
    config = response.json()
    config["expectedRevision"] = config.pop("revision")
    model = config["pipelines"][0]
    start = next(s for s in model["stages"] if s["role"] == "start")
    work = next(s for s in model["stages"] if s["role"] == "normal")
    start["wipLimit"] = 1
    work["countsTowardWip"] = True
    response = await client.put(url, headers=headers, json=config)
    assert response.status_code == HTTPStatus.OK, response.text
    final = next(s for s in model["stages"] if s["role"] == "success")
    return final["key"], work["key"]


def test_crm_stage_capacity_and_shared_performer() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        headers = case.admin_headers
        records = TaskTestRecords(client, headers)
        final_key, work_key = await configure_pipeline(client, harness, headers)
        meta = (
            await client.get(f"/api/metadata/objects/{OBJECT}", headers=headers)
        ).json()["modelRevision"]

        async def create() -> httpx.Response:
            return await client.post(
                f"/api/records/{OBJECT}",
                headers=headers,
                json={"values": {"name": "Card"}, "modelRevision": meta},
            )

        race = await asyncio.gather(create(), create())
        assert sorted(r.status_code for r in race) == [
            HTTPStatus.CREATED,
            HTTPStatus.CONFLICT,
        ], [r.text for r in race]
        assert (
            next(r for r in race if r.status_code == HTTPStatus.CONFLICT).json()[
                "error"
            ]["code"]
            == "COLUMN_WIP_LIMIT"
        )
        first = next(
            r.json()["id"] for r in race if r.status_code == HTTPStatus.CREATED
        )
        contact = await records.create("Contact", name="Alex")
        link = f"/api/iam/users/{case.admin_id}/contact"
        current = (await client.get(link, headers=headers)).json()
        response = await client.put(
            link, headers=headers, json={**current, "contactId": contact}
        )
        assert response.status_code == HTTPStatus.OK, response.text
        planning = "/api/task-planning"
        sections = (await client.get(f"{planning}/resources", headers=headers)).json()[
            "sections"
        ]
        section = next(s["id"] for s in sections if s["kind"] == "person")
        performer = await records.create(
            "Performer", name="Lead", section=section, contact=contact, wipLimit=1
        )
        listing = await records.create("TaskList", name="Tasks")
        board, stage = await create_test_board(client, headers, listing)
        boards_url = f"{planning}/lists/{listing}/boards"
        boards = (await client.get(boards_url, headers=headers)).json()
        boards["boards"][0]["allowedTypeIds"] = ["task"]
        next(s for s in boards["boards"][0]["stages"] if s["id"] == stage)[
            "countsTowardWip"
        ] = True
        response = await client.put(
            boards_url,
            headers=headers,
            json={"expectedRevision": boards["revision"], "boards": boards["boards"]},
        )
        assert response.status_code == HTTPStatus.OK, response.text
        task = await records.create(
            "Task", name="Task", lists=[listing], requestedPerformers=[performer]
        )

        async def place() -> httpx.Response:
            row = await records.get("Task", task)
            return await client.post(
                f"/api/records/Task/{task}/distribute",
                headers=headers,
                json={
                    "expectedVersion": row["version"],
                    "modelRevision": row["modelRevision"],
                    "listId": listing,
                    "boardId": board,
                    "stageId": stage,
                    "typeId": "task",
                },
            )

        await records.patch(OBJECT, first, status=work_key)
        second = await records.create(OBJECT, name="Second", owner=str(case.member_id))
        await records.patch(OBJECT, second, status=work_key)
        occupied = await place()
        assert occupied.status_code == HTTPStatus.CONFLICT, occupied.text
        assert occupied.json()["error"]["code"] == "PERFORMER_WIP_LIMIT"
        row = await records.get(OBJECT, second)
        moved = await client.patch(
            f"/api/records/{OBJECT}/{second}",
            headers=headers,
            json={
                "modelRevision": meta,
                "expectedVersion": row["version"],
                "values": {"owner": str(case.admin_id)},
            },
        )
        assert moved.status_code == HTTPStatus.CONFLICT, moved.text
        await records.patch(OBJECT, first, status=final_key)
        placed = await place()
        assert placed.status_code == HTTPStatus.OK, placed.text
        third = await records.create(OBJECT, name="Third")
        row = await records.get(OBJECT, third)
        blocked = await client.patch(
            f"/api/records/{OBJECT}/{third}",
            headers=headers,
            json={
                "modelRevision": meta,
                "expectedVersion": row["version"],
                "values": {"status": work_key},
            },
        )
        assert blocked.status_code == HTTPStatus.CONFLICT, blocked.text
        assert blocked.json()["error"]["code"] == "PERFORMER_WIP_LIMIT"
        assert (await records.get(OBJECT, third))["version"] == row["version"]

    run_http_scenario(scenario)


LIMITS = [
    ("board", "wipLimit", "BOARD_WIP_LIMIT"),
    ("board", "wipLimitPerPerformer", "BOARD_PERFORMER_WIP_LIMIT"),
    ("column", "wipLimit", "COLUMN_WIP_LIMIT"),
    ("column", "wipLimitPerPerformer", "COLUMN_PERFORMER_WIP_LIMIT"),
]


@pytest.mark.parametrize(("scope", "field", "code"), LIMITS)
def test_crm_local_limits_without_resource_policy(
    scope: str, field: str, code: str
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        headers = case.admin_headers
        records = TaskTestRecords(client, headers)
        final_key, work_key = await configure_pipeline(client, harness, headers)
        url = f"/api/pipelines/{OBJECT}"
        config = (await client.get(f"{url}/settings", headers=headers)).json()
        config["expectedRevision"] = config.pop("revision")
        model = config["pipelines"][0]
        start = next(s for s in model["stages"] if s["role"] == "start")
        start["wipLimit"] = None
        start["countsTowardBoardWip"] = scope == "board"
        work = next(s for s in model["stages"] if s["key"] == work_key)
        work["countsTowardBoardWip"] = scope == "board"
        work["countsTowardWip"] = False
        (model if scope == "board" else start)[field] = 1
        updated = await client.put(url, headers=headers, json=config)
        assert updated.is_success, updated.text
        revision = (
            await client.get(f"/api/metadata/objects/{OBJECT}", headers=headers)
        ).json()["modelRevision"]

        async def create(owner: str) -> httpx.Response:
            return await client.post(
                f"/api/records/{OBJECT}",
                headers=headers,
                json={
                    "modelRevision": revision,
                    "values": {"name": "Owned", "owner": owner},
                },
            )

        winner, other = sorted(
            await asyncio.gather(
                create(str(case.admin_id)), create(str(case.admin_id))
            ),
            key=lambda r: r.status_code,
        )
        assert winner.status_code == HTTPStatus.CREATED, winner.text
        assert other.status_code == HTTPStatus.CONFLICT, other.text
        assert other.json()["error"]["code"] == code
        options = await client.post(
            f"/api/options/{OBJECT}/status/resolve",
            headers=headers,
            json={"modelRevision": revision, "values": {"owner": str(case.admin_id)}},
        )
        assert options.is_success, options.text
        assert not options.json()["items"]
        other_owner = await create(str(case.member_id))
        assert other_owner.status_code == (
            HTTPStatus.CREATED
            if field == "wipLimitPerPerformer"
            else HTTPStatus.CONFLICT
        ), other_owner.text
        if other_owner.is_success:
            row = other_owner.json()
            denied = await client.patch(
                f"/api/records/{OBJECT}/{row['id']}",
                headers=headers,
                json={
                    "modelRevision": revision,
                    "expectedVersion": row["version"],
                    "values": {"owner": str(case.admin_id)},
                },
            )
            assert denied.json()["error"]["code"] == code
        await records.patch(OBJECT, winner.json()["id"], status=work_key)
        if scope == "board":
            retained = await create(str(case.admin_id))
            assert retained.json()["error"]["code"] == code
            await records.patch(OBJECT, winner.json()["id"], status=final_key)
        assert (await create(str(case.admin_id))).status_code == HTTPStatus.CREATED

    run_http_scenario(scenario)


@pytest.mark.parametrize(("scope", "field", "code"), LIMITS)
def test_task_local_limits_without_resource_policy(
    scope: str, field: str, code: str
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        headers = case.admin_headers
        records = TaskTestRecords(client, headers)
        listing = await records.create("TaskList", name="Scope")
        board_id, start_id = await create_test_board(client, headers, listing)
        url = f"/api/task-planning/lists/{listing}/boards"
        config = (await client.get(url, headers=headers)).json()
        board = config["boards"][0]
        start = next(s for s in board["stages"] if s["id"] == start_id)
        start["countsTowardBoardWip"] = scope == "board"
        (board if scope == "board" else start)[field] = 1
        saved = await client.put(
            url,
            headers=headers,
            json={"expectedRevision": config["revision"], "boards": [board]},
        )
        assert saved.is_success, saved.text
        tasks = [
            await records.create("Task", name=n, lists=[listing])
            for n in ("first", "next")
        ]

        async def distribute(task: str, user: str) -> httpx.Response:
            row = await records.get("Task", task)
            return await client.post(
                f"/api/records/Task/{task}/distribute",
                headers=headers,
                json={
                    "modelRevision": row["modelRevision"],
                    "expectedVersion": row["version"],
                    "listId": listing,
                    "boardId": board_id,
                    "stageId": start_id,
                    "typeId": "meeting",
                    "assigneeId": user,
                },
            )

        results = await asyncio.gather(
            *(distribute(t, str(case.member_id)) for t in tasks)
        )
        assert sorted(r.status_code for r in results) == [
            HTTPStatus.OK,
            HTTPStatus.CONFLICT,
        ], [r.text for r in results]
        loser, denied = next(
            (t, r)
            for t, r in zip(tasks, results, strict=True)
            if r.status_code == HTTPStatus.CONFLICT
        )
        assert denied.json()["error"]["code"] == code
        preview = await client.post(
            f"/api/task-planning/tasks/{loser}/wip-preview",
            headers=headers,
            json={
                "boardId": board_id,
                "stageId": start_id,
                "typeId": "meeting",
                "assigneeId": str(case.member_id),
            },
        )
        assert preview.is_success, preview.text
        assert preview.json()["allowed"] is False
        retry = await distribute(loser, str(case.admin_id))
        assert retry.status_code == (
            HTTPStatus.OK if field == "wipLimitPerPerformer" else HTTPStatus.CONFLICT
        ), retry.text

    run_http_scenario(scenario)
