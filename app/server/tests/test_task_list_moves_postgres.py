"""One task occupies one workspace list and keeps its identity when moved."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from http import HTTPStatus
from pathlib import Path
from typing import TYPE_CHECKING, cast
from uuid import UUID

import pytest
from sqlalchemy import Index, delete
from sqlalchemy.exc import IntegrityError

from mp_crm.core.access.models import Permission
from mp_crm.orm.relations.tables import relation_query_table
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.definitions import read_object_resources
from mp_crm.records.errors import DefinitionError
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.storage import task_list_locations
from tests.presentation_support import apply
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_task_deadline_postgres import TaskTestRecords

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator

    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


@asynccontextmanager
async def ambiguous_membership(
    harness: IdentityHarness, task: str, private: str, public: str
) -> AsyncGenerator[None]:
    registry = await harness.container.get(Registry)
    uow = await harness.container.get(SqlAlchemyUnitOfWork)
    graph = await uow.execute(lambda: registry.relations(uow.session), read=True)
    async with harness.database.engine.begin() as connection:
        relation = graph.get("Task", "lists")
        edge = relation_query_table(relation)
        index = Index(f"uq_{relation.id.hex}_task_list", edge.c.source_id, unique=True)
        await connection.run_sync(lambda sync: index.drop(sync, checkfirst=True))
        await connection.execute(
            edge.insert().values(source_id=UUID(task), target_id=UUID(public))
        )
        await connection.execute(
            delete(task_list_locations).where(
                task_list_locations.c.task_id == UUID(task)
            )
        )

    applier = await harness.container.get(SchemaApplier)
    with pytest.raises(DefinitionError, match=task) as conflict:
        async with harness.database.engine.begin() as connection:
            await applier.upgrade_storage(connection)
    assert private in str(conflict.value)
    assert public in str(conflict.value)
    yield
    async with harness.database.engine.begin() as connection:
        await applier.upgrade_storage(connection)
        await applier.upgrade_storage(connection)
    with pytest.raises(IntegrityError, match=f"uq_{relation.id.hex}_task_list"):
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                edge.insert().values(source_id=UUID(task), target_id=UUID(private))
            )


def test_ambiguous_legacy_tasks_keep_privacy_until_one_atomic_move() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(harness, case, Permission("Task", "read", "all"))
        await assign_test_role(harness, case)
        records = TaskTestRecords(client, case.admin_headers)
        private = await records.create("TaskList", name="Private", isPrivate=True)
        public = await records.create("TaskList", name="Public")
        task = await records.create("Task", name="Draft programme", lists=[private])
        row = await records.get("Task", task)
        duplicate = await client.patch(
            f"/api/records/Task/{task}",
            headers=case.admin_headers,
            json={
                "expectedVersion": row["version"],
                "modelRevision": row["modelRevision"],
                "values": {"lists": [private, public]},
            },
        )
        assert duplicate.status_code == HTTPStatus.CONFLICT, duplicate.text
        async with ambiguous_membership(harness, task, private, public):

            async def tasks(view: dict[str, str], headers: dict[str, str]) -> set[str]:
                response = await client.post(
                    "/api/records/Task/query",
                    headers=headers,
                    json={"taskWorkspace": view},
                )
                assert response.status_code == HTTPStatus.OK, response.text
                return {str(item["id"]) for item in response.json()["items"]}

            owner = case.admin_headers
            assert await tasks({"kind": "inbox"}, owner) == {task}
            assert await tasks({"kind": "inbox"}, case.member_headers) == set()
            for old in (private, public):
                assert await tasks({"kind": "list", "listId": old}, owner) == set()

            command = {
                "expectedVersion": row["version"],
                "modelRevision": row["modelRevision"],
                "targetListId": public,
            }
            endpoint = f"/api/records/Task/{task}/move-list"
            pending = await client.post(endpoint, headers=owner, json=command)
            assert pending.status_code == HTTPStatus.OK, pending.text
            assert pending.json()["confirmationRequired"] is True
            assert (await records.get("Task", task))["version"] == row["version"]
            assert await tasks({"kind": "inbox"}, case.member_headers) == set()

            first, second = await asyncio.gather(
                *(
                    client.post(
                        endpoint, headers=owner, json={**command, "confirmed": True}
                    )
                    for _ in range(2)
                )
            )
            assert {first.status_code, second.status_code} == {
                HTTPStatus.OK,
                HTTPStatus.CONFLICT,
            }
            saved = first if first.status_code == HTTPStatus.OK else second
            assert saved.json()["record"]["id"] == task
        location = await client.get(
            f"/api/records/Task/{task}/list-location", headers=owner
        )
        assert location.status_code == HTTPStatus.OK, location.text
        assert location.json() == {"kind": "list", "ambiguous": False, "listId": public}
        assert await tasks({"kind": "list", "listId": public}, owner) == {task}
        # Creating in a private list assigns the task to its owner.
        assert await tasks({"kind": "inbox"}, owner) == {task}
        saved_row = saved.json()["record"]
        seen = await client.post(
            f"/api/records/Task/{task}/assignment-seen",
            headers=owner,
            json={
                "expectedVersion": saved_row["version"],
                "modelRevision": saved_row["modelRevision"],
            },
        )
        assert seen.status_code == HTTPStatus.OK, seen.text
        assert seen.json()["changed"] is True
        assert await tasks({"kind": "inbox"}, owner) == set()
        assert await tasks({"kind": "list", "listId": private}, owner) == set()

    run_http_scenario(scenario)


def test_two_destinations_compete_for_one_task_without_a_list() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        records = TaskTestRecords(client, case.admin_headers)
        left = await records.create("TaskList", name="Recording")
        right = await records.create("TaskList", name="Editing")
        parent = await records.create("Task", name="Release")
        task = await records.create(
            "Task", name="Draft", parent=parent, assignee=str(case.admin_id)
        )
        row = await records.get("Task", task)

        async def mine() -> set[str]:
            result = await client.post(
                "/api/records/Task/query",
                headers=case.admin_headers,
                json={
                    "filters": [
                        {
                            "field": "assignee",
                            "op": "eq",
                            "value": {"$context": "current_user"},
                        }
                    ]
                },
            )
            assert result.is_success, result.text
            return {item["id"] for item in result.json()["items"]}

        assert task in await mine()
        responses = await asyncio.gather(
            *(
                client.post(
                    f"/api/records/Task/{task}/move-list",
                    headers=case.admin_headers,
                    json={
                        "targetListId": target,
                        "modelRevision": row["modelRevision"],
                        "expectedVersion": row["version"],
                    },
                )
                for target in (left, right)
            )
        )
        assert sorted(r.status_code for r in responses) == [
            HTTPStatus.OK,
            HTTPStatus.CONFLICT,
        ]
        winner = left if responses[0].is_success else right
        location = await client.get(
            f"/api/records/Task/{task}/list-location", headers=case.admin_headers
        )
        assert location.json()["listId"] == winner, location.text
        assert task in await mine()
        after = await records.get("Task", task)
        assert after["id"] == row["id"]
        assert after["values"] == row["values"]

    run_http_scenario(scenario)


def test_manual_task_order_is_per_list_and_applies_before_pagination() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        records = TaskTestRecords(client, case.admin_headers)
        first_list = await records.create("TaskList", name="First list")
        second_list = await records.create("TaskList", name="Second list")
        first = await records.create("Task", name="First", lists=[first_list])
        second = await records.create("Task", name="Second", lists=[first_list])
        row = await records.get("Task", second)
        response = await client.post(
            f"/api/records/Task/{second}/reorder-list",
            headers=case.admin_headers,
            json={
                "expectedVersion": row["version"],
                "modelRevision": row["modelRevision"],
                "listId": first_list,
                "anchor": first,
                "placement": "before",
            },
        )
        assert response.status_code == HTTPStatus.OK, response.text

        async def tasks(list_id: str, **selection: object) -> list[str]:
            response = await client.post(
                "/api/records/Task/query",
                headers=case.admin_headers,
                json={
                    "taskWorkspace": {"kind": "list", "listId": list_id},
                    **selection,
                },
            )
            assert response.status_code == HTTPStatus.OK, response.text
            return [str(item["id"]) for item in response.json()["items"]]

        assert await tasks(first_list) == [second, first]
        assert await tasks(first_list, limit=1, offset=1) == [first]
        assert await tasks(first_list, sortField="name") == [first, second]
        assert await tasks(second_list) == []
        await records.patch("Task", second, lists=[second_list])
        await records.patch("Task", second, lists=[first_list])
        assert await tasks(first_list) == [first, second]

        child = await records.create("Task", name="Nested", parent=first)
        target = await records.get("Task", second)

        async def beside(anchor: str, version: int) -> httpx.Response:
            return await client.post(
                f"/api/records/Task/{second}/reorder-list",
                headers=case.admin_headers,
                json={
                    "expectedVersion": version,
                    "modelRevision": target["modelRevision"],
                    "listId": first_list,
                    "anchor": anchor,
                    "placement": "after",
                    "asSibling": True,
                },
            )

        original_version = cast("int", target["version"])
        nested = await beside(child, original_version)
        assert nested.is_success, nested.text
        updated = await records.get("Task", second)
        updated_version = cast("int", updated["version"])
        assert updated_version > original_version
        root = await beside(first, updated_version)
        assert root.is_success, root.text

    run_http_scenario(scenario)


def test_move_to_another_users_private_list_preserves_source_membership() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(
            harness,
            case,
            Permission("Task", "read", "all"),
            Permission("Task", "update", "all"),
            Permission("Task", "relate", "all"),
            Permission("TaskList", "read", "all"),
        )
        await assign_test_role(harness, case)
        records = TaskTestRecords(client, case.admin_headers)
        source = await records.create("TaskList", name="Public list")
        private = await records.create("TaskList", name="Private list", isPrivate=True)
        task = await records.create("Task", name="Keep membership", lists=[source])
        member = TaskTestRecords(client, case.member_headers)
        row = await member.get("Task", task)
        response = await client.post(
            f"/api/records/Task/{task}/move-list",
            headers=case.member_headers,
            json={
                "modelRevision": row["modelRevision"],
                "expectedVersion": row["version"],
                "sourceListId": source,
                "targetListId": private,
            },
        )
        assert response.status_code == HTTPStatus.NOT_FOUND, response.text
        assert (await records.get("Task", task))["version"] == row["version"]
        result = await client.post(
            "/api/records/Task/query",
            headers=case.admin_headers,
            json={"taskWorkspace": {"kind": "list", "listId": source}},
        )
        assert result.status_code == HTTPStatus.OK, result.text
        assert [item["id"] for item in result.json()["items"]] == [task]

    run_http_scenario(scenario)


def test_ordering_from_a_preset_reuses_the_task_order_before_pagination() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        records = TaskTestRecords(client, case.admin_headers)
        task_list = await records.create("TaskList", name="Task order")
        first = await records.create("Task", name="First", lists=[task_list])
        second = await records.create("Task", name="Second", lists=[task_list])
        row = await records.get("Task", second)
        reorder = await client.post(
            f"/api/records/Task/{second}/reorder-list",
            headers=case.admin_headers,
            json={
                "expectedVersion": row["version"],
                "modelRevision": row["modelRevision"],
                "anchor": first,
                "placement": "before",
            },
        )
        assert reorder.status_code == HTTPStatus.OK, reorder.text
        preset = await client.post(
            "/api/records/Task/query",
            headers=case.admin_headers,
            json={"limit": 1},
        )
        assert preset.status_code == HTTPStatus.OK, preset.text
        assert [row["id"] for row in preset.json()["items"]] == [second]
        listing = await client.post(
            "/api/records/Task/query",
            headers=case.admin_headers,
            json={"taskWorkspace": {"kind": "list", "listId": task_list}},
        )
        assert listing.status_code == HTTPStatus.OK, listing.text
        assert [row["id"] for row in listing.json()["items"]] == [first, second]

    run_http_scenario(scenario)


def test_list_template_switch_keeps_custom_task_value() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        records = TaskTestRecords(client, case.admin_headers)
        first = await records.create("TaskList", name="Recording")
        second = await records.create("TaskList", name="Editing")
        source = read_object_resources(
            Path(__file__).parents[2] / "resources/server/metadata/system/objects/Task"
        )
        cast("dict[str, object]", source["fields"])["recordingRoom"] = {
            "type": "short_text"
        }
        field = {
            "kind": "field",
            "field": "recordingRoom",
            "id": "room-field",
            "x": 0,
            "y": 0,
            "width": 12,
            "height": 0.5,
        }
        layout: dict[str, object] = {
            "formatVersion": 4,
            "entity": "Task",
            "kind": "detail",
            "main": {
                "id": "main-group",
                "kind": "group",
                "x": 0,
                "y": 0,
                "width": 12,
                "height": 1,
                "children": [],
            },
            "tabs": [{"id": "task-tab", "widgets": []}],
            "startTab": "task-tab",
            "taskListTemplates": {f"list:{first}": [field], f"list:{second}": []},
        }
        await apply(harness, source, (layout,))
        task = await records.create(
            "Task", name="Session", recordingRoom="Room B", lists=[first]
        )

        async def fields() -> list[str]:
            response = await client.get(
                f"/api/records/Task/{task}/list-template",
                headers=case.admin_headers,
            )
            assert response.status_code == HTTPStatus.OK, response.text
            return [
                item["field"] for item in response.json()["layout"]["main"]["children"]
            ]

        assert await fields() == ["recordingRoom"]
        row = await records.get("Task", task)
        moved = await client.post(
            f"/api/records/Task/{task}/move-list",
            headers=case.admin_headers,
            json={
                "expectedVersion": row["version"],
                "modelRevision": row["modelRevision"],
                "sourceListId": first,
                "targetListId": second,
            },
        )
        assert moved.status_code == HTTPStatus.OK, moved.text
        assert await fields() == []
        assert (
            cast("dict[str, object]", (await records.get("Task", task))["values"])[
                "recordingRoom"
            ]
            == "Room B"
        )

    run_http_scenario(scenario)
