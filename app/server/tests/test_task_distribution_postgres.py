"""Distribution, stage filters and a concurrent return use one task version."""

from __future__ import annotations

import asyncio
from http import HTTPStatus
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest

from mp_crm.records.definitions import parse_definition
from mp_crm.records.schema import SchemaApplier
from tests.test_access_postgres import setup_access_scenario
from tests.test_auth_postgres import run_http_scenario
from tests.test_task_context_postgres import context_entity
from tests.test_task_deadline_postgres import TaskTestRecords

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


async def create_test_board(
    client: httpx.AsyncClient, headers: dict[str, str], list_id: str
) -> tuple[str, str]:
    board_id = str(uuid4())
    response = await client.put(
        f"/api/task-planning/lists/{list_id}/boards",
        headers=headers,
        json={
            "expectedRevision": 0,
            "boards": [
                {
                    "id": board_id,
                    "key": "audio",
                    "name": "Audio",
                    "allowedTypeIds": ["meeting", "call"],
                    "aggregateField": "name",
                    "aggregateOperation": "count",
                }
            ],
        },
    )
    assert response.is_success, response.text
    return board_id, str(response.json()["boards"][0]["defaultStageId"])


async def _distribution_scenario(
    client: httpx.AsyncClient, harness: IdentityHarness
) -> None:
    case = await setup_access_scenario(client, harness)
    headers = case.admin_headers
    records = TaskTestRecords(client, headers)
    list_id = await records.create("TaskList", name="Production")
    task = await records.create("Task", name="Record demo", lists=[list_id])
    board_id, default_stage = await create_test_board(client, headers, list_id)

    async def visible(*, assignee: str | None = None, **filters: object) -> set[str]:
        response = await client.post(
            "/api/records/Task/query",
            headers=headers,
            json={
                "taskWorkspace": {"kind": "list", "listId": list_id, **filters},
                "filters": [
                    {
                        "field": "assignee",
                        "op": "has",
                        "value": {"objectKey": "User", "recordId": assignee},
                    }
                ]
                if assignee
                else [],
            },
        )
        assert response.is_success, response.text
        return {item["id"] for item in response.json()["items"]}

    assert task in await visible(backlog=True)
    await check_empty_board(
        client, headers, {"kind": "list", "listId": list_id}, task, board_id
    )
    before = await records.get("Task", task)
    version = {
        "expectedVersion": before["version"],
        "modelRevision": before["modelRevision"],
    }
    url = f"/api/records/Task/{task}/distribute"
    request = {
        **version,
        "listId": list_id,
        "boardId": board_id,
        "assigneeId": str(case.member_id),
    }
    choice = await client.post(url, headers=headers, json=request)
    assert choice.is_success, choice.text
    assert choice.json() == {"record": None, "typeChoices": ["meeting", "call"]}
    responses = await asyncio.gather(
        *(
            client.post(url, headers=headers, json={**request, "typeId": "meeting"})
            for _ in range(2)
        )
    )
    assert {r.status_code for r in responses} == {
        HTTPStatus.OK,
        HTTPStatus.CONFLICT,
    }, [r.text for r in responses]
    assigned = next(r.json()["record"] for r in responses if r.is_success)
    assert assigned["values"]["stageId"] == default_stage
    assert assigned["values"]["boardId"] == board_id
    assert assigned["values"]["typeId"] == "meeting"
    assert task in await visible(assignee=str(case.member_id))
    assert task in await visible(boardId=board_id)
    await check_occupied_board(
        client, headers, {"kind": "list", "listId": list_id}, board_id, default_stage
    )
    assert task not in await visible(backlog=True)
    version["expectedVersion"] = assigned["version"]
    forged = await client.patch(
        f"/api/records/Task/{task}",
        headers=headers,
        json={**version, "values": {"boardId": None}},
    )
    assert (
        HTTPStatus.BAD_REQUEST <= forged.status_code < HTTPStatus.INTERNAL_SERVER_ERROR
    )
    returned = await client.post(
        url, headers=headers, json={**version, "listId": list_id, "boardId": None}
    )
    assert returned.is_success, returned.text
    values = returned.json()["record"]["values"]
    assert values["boardId"] is None
    assert values["stageId"] is None
    assert values["typeId"] == "meeting"
    assert task not in await visible(assignee=str(case.member_id))
    assert task in await visible(backlog=True)
    assert task not in await visible(boardId=board_id)

    other_list = await records.create("TaskList", name="Archive")
    latest = await records.get("Task", task)
    placed = await client.post(
        url,
        headers=headers,
        json={**request, "typeId": "call", "expectedVersion": latest["version"]},
    )
    assert placed.is_success, placed.text
    replaced = await client.post(
        f"/api/records/Task/{task}/move-list",
        headers=headers,
        json={
            "expectedVersion": placed.json()["record"]["version"],
            "modelRevision": before["modelRevision"],
            "sourceListId": list_id,
            "targetListId": other_list,
            "confirmed": True,
        },
    )
    assert replaced.is_success, replaced.text
    new_values = replaced.json()["record"]["values"]
    assert new_values["boardId"] is None
    assert new_values["stageId"] is None
    assert new_values["typeId"] == "call"


def test_distribute_task_and_return_to_list_backlog() -> None:
    run_http_scenario(_distribution_scenario)


def test_crm_board_catalog_backlog_and_board_are_scoped_to_the_context() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(
                connection, [parse_definition(context_entity("Project", enabled=True))]
            )
        case = await setup_access_scenario(client, harness)
        headers = case.admin_headers
        records = TaskTestRecords(client, headers)
        project = await records.create("Project", name="Album")
        task = await records.create(
            "Task",
            name="Record",
            contexts=[{"objectKey": "Project", "recordId": project}],
        )
        meta = await client.get("/api/metadata/objects/Project", headers=headers)
        owner = meta.json()["objectId"]
        board, stage = await create_test_board(client, headers, owner)

        async def visible(**scope: object) -> set[str]:
            result = await client.post(
                "/api/records/Task/query",
                headers=headers,
                json={
                    "taskWorkspace": {"kind": "crm", "objectKey": "Project", **scope}
                },
            )
            assert result.is_success, result.text
            return {row["id"] for row in result.json()["items"]}

        workspace = {"kind": "crm", "objectKey": "Project"}
        await check_empty_board(client, headers, workspace, task, board)
        assert task in await visible(backlog=True)
        preview = await client.post(
            f"/api/task-planning/tasks/{task}/wip-preview",
            headers=headers,
            json={"boardId": board, "stageId": stage, "typeId": "call"},
        )
        assert preview.is_success, preview.text
        assert preview.json()["allowed"] is True
        before = await records.get("Task", task)
        move = await client.post(
            f"/api/records/Task/{task}/distribute",
            headers=headers,
            json={
                "listId": owner,
                "boardId": board,
                "typeId": "call",
                "expectedVersion": before["version"],
                "modelRevision": before["modelRevision"],
            },
        )
        assert move.is_success, move.text
        assert move.json()["record"]["values"]["stageId"] == stage
        await check_occupied_board(client, headers, workspace, board, stage)
        assert task in await visible(boardId=board)
        assert task not in await visible(backlog=True)
        moved_to_inbox = await client.post(
            f"/api/records/Task/{task}/move-list",
            headers=headers,
            json={
                "expectedVersion": move.json()["record"]["version"],
                "modelRevision": before["modelRevision"],
                "confirmed": True,
            },
        )
        assert moved_to_inbox.is_success, moved_to_inbox.text
        assert moved_to_inbox.json()["record"]["values"]["boardId"] is None
        assert task not in await visible(boardId=board)
        forbidden = await client.get(
            f"/api/task-planning/lists/{owner}/boards", headers=case.member_headers
        )
        assert forbidden.status_code == HTTPStatus.FORBIDDEN, forbidden.text
        denied = await client.post(
            "/api/views/Task/kanban/board",
            headers=case.member_headers,
            json={"taskWorkspace": {**workspace, "boardId": board}},
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario, timeout=90)


async def check_empty_board(
    client: httpx.AsyncClient,
    headers: dict[str, str],
    workspace: dict[str, str],
    task: str,
    board_id: str,
) -> None:
    view = "/api/views/Task/kanban"
    backlog = await client.post(
        view + "/board",
        headers=headers,
        json={"taskWorkspace": {**workspace, "backlog": True}},
    )
    assert backlog.is_success, backlog.text
    assert [r["id"] for r in backlog.json()["pages"][0]["items"]] == [task]
    assert backlog.json()["columns"][0]["optionKey"] == "backlog"
    scoped = await client.post(
        view + "/board",
        headers=headers,
        json={"taskWorkspace": {**workspace, "boardId": board_id}},
    )
    assert scoped.is_success, scoped.text
    assert all(column["aggregate"]["value"] == 0 for column in scoped.json()["columns"])


async def check_occupied_board(
    client: httpx.AsyncClient,
    headers: dict[str, str],
    workspace: dict[str, str],
    board_id: str,
    default_stage: str,
) -> None:
    view = "/api/views/Task/kanban"
    payload = {"taskWorkspace": {**workspace, "boardId": board_id}}
    scoped = await client.post(view + "/board", headers=headers, json=payload)
    assert scoped.is_success, scoped.text
    column = next(
        c for c in scoped.json()["columns"] if c["optionKey"] == default_stage
    )
    assert column["count"] == column["aggregate"]["value"] == 1
    page = await client.post(
        view + "/cards",
        headers=headers,
        json={**payload, "optionKey": default_stage, "limit": 1},
    )
    assert page.is_success, page.text
    assert page.json()["items"][0]["values"]["boardId"] == board_id


async def ordering_owner(
    client: httpx.AsyncClient,
    records: TaskTestRecords,
    headers: dict[str, str],
    *,
    crm: bool,
) -> tuple[str, dict[str, object], dict[str, str]]:
    if crm:
        project = await records.create("Project", name="Album")
        meta = await client.get("/api/metadata/objects/Project", headers=headers)
        owner = meta.json()["objectId"]
        membership: dict[str, object] = {
            "contexts": [{"objectKey": "Project", "recordId": project}]
        }
        workspace = {"kind": "crm", "objectKey": "Project"}
    else:
        owner = await records.create("TaskList", name="Album")
        membership = {"lists": [owner]}
        workspace = {"kind": "list", "listId": owner}
    return owner, membership, workspace


@pytest.mark.parametrize("crm", [False, True])
def test_card_placement_survives_reload_and_rejects_foreign_anchors(
    *, crm: bool
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        if crm:
            applier = await harness.container.get(SchemaApplier)
            async with harness.database.engine.begin() as connection:
                await applier.apply_definitions(
                    connection,
                    [parse_definition(context_entity("Project", enabled=True))],
                )
        case = await setup_access_scenario(client, harness)
        headers = case.admin_headers
        records = TaskTestRecords(client, headers)
        owner, membership, workspace = await ordering_owner(
            client, records, headers, crm=crm
        )
        board, stage = await create_test_board(client, headers, owner)
        first = await records.create("Task", name="Shown first", **membership)
        middle = await records.create("Task", name="Hidden middle", **membership)
        last = await records.create("Task", name="Shown last", **membership)
        other = await records.create("TaskList", name="Other")
        foreign = await records.create("Task", name="Elsewhere", lists=[other])

        async def place(
            task: str,
            target: str | None,
            kind: str,
            anchor: str | None = None,
            *,
            version: object = None,
        ) -> httpx.Response:
            record = await records.get("Task", task)
            return await client.post(
                f"/api/records/Task/{task}/distribute",
                headers=headers,
                json={
                    "listId": owner,
                    "boardId": target,
                    **({"stageId": stage, "typeId": "call"} if target else {}),
                    "expectedVersion": version
                    if version is not None
                    else record["version"],
                    "modelRevision": record["modelRevision"],
                    "placement": {
                        "kind": kind,
                        **({"recordId": anchor} if anchor else {}),
                    },
                },
            )

        async def order(target: str | None, *, search: str | None = None) -> list[str]:
            response = await client.post(
                "/api/views/Task/kanban/cards",
                headers=headers,
                json={
                    "taskWorkspace": {
                        **workspace,
                        **({"boardId": target} if target else {"backlog": True}),
                    },
                    "optionKey": stage if target else "backlog",
                    **({"search": search} if search else {}),
                },
            )
            assert response.is_success, response.text
            return [item["id"] for item in response.json()["items"]]

        for task in (first, middle, last):
            result = await place(task, board, "end")
            assert result.is_success, result.text
        assert await order(board) == [first, middle, last]
        result = await place(last, board, "before", first)
        assert result.is_success, result.text
        assert await order(board) == [last, first, middle]
        assert await order(board, search="Shown") == [last, first]
        result = await place(last, board, "after", middle)
        assert result.is_success, result.text
        assert await order(board) == [first, middle, last]
        current = await records.get("Task", last)
        invalid = await place(last, None, "before", foreign)
        assert invalid.status_code == HTTPStatus.NOT_FOUND, invalid.text
        assert (await records.get("Task", last))["version"] == current["version"]
        assert await order(board) == [first, middle, last]
        assert await order(None) == []
        for task in (first, last):
            result = await place(task, None, "start")
            assert result.is_success, result.text
        assert await order(None) == [last, first]
        current = await records.get("Task", last)
        responses = await asyncio.gather(
            *(
                place(last, None, "after", first, version=current["version"])
                for _ in range(2)
            )
        )
        assert sorted(r.status_code for r in responses) == [
            HTTPStatus.OK,
            HTTPStatus.CONFLICT,
        ]
        assert await order(None) == [first, last]

    run_http_scenario(scenario, timeout=90)
