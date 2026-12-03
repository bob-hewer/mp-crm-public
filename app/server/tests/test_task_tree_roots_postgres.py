"""Tree scopes count and paginate visible roots before applying page bounds."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest

from mp_crm.core.access.models import Permission
from mp_crm.records.definitions import parse_definition
from mp_crm.records.schema import SchemaApplier
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_task_context_postgres import context_entity
from tests.test_task_deadline_postgres import TaskTestRecords, seed_legacy_task_parent

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_root_membership_pagination_and_filtered_children() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        records = TaskTestRecords(client, case.admin_headers)
        workspace = await records.create("TaskList", name="Tree project")
        parent = await records.create("Task", name="A parent", lists=[workspace])
        child = await records.create(
            "Task", name="B child", lists=[workspace], parent=parent
        )
        await records.create(
            "Task", name="C grandchild", lists=[workspace], parent=child
        )
        elsewhere = await records.create("Task", name="Inbox parent")
        visible = await records.create(
            "Task", name="D listed", lists=[workspace], parent=elsewhere
        )
        base: dict[str, object] = {
            "taskWorkspace": {"kind": "list", "listId": workspace},
            "taskTreeRoots": True,
            "sortField": "name",
            "limit": 1,
        }
        for params, total, ids in (
            ({}, 2, [parent]),
            ({"offset": 1}, 2, [visible]),
            ({"search": "B child"}, 1, [child]),
            (
                {"filters": [{"field": "name", "op": "eq", "value": "B child"}]},
                1,
                [child],
            ),
            ({"taskTreeRoots": False}, 4, [parent]),
            ({"taskWorkspace": {"kind": "inbox"}, "limit": 10}, 2, [parent, elsewhere]),
        ):
            response = await client.post(
                "/api/views/Task/table/query",
                headers=case.admin_headers,
                json={**base, **params},
            )
            assert response.is_success, response.text
            assert response.json()["total"] == total, params
            assert [item["id"] for item in response.json()["items"]] == ids
        await records.patch("Task", child, assignee=str(case.member_id))
        await permission_rules(
            harness,
            case,
            Permission("Task", "read", "own"),
            Permission("TaskList", "read", "all"),
        )
        await assign_test_role(harness, case)
        response = await client.post(
            "/api/views/Task/table/query", headers=case.member_headers, json=base
        )
        assert response.is_success, response.text
        assert response.json()["total"] == 1
        assert [item["id"] for item in response.json()["items"]] == [child]

    run_http_scenario(scenario)


def test_crm_tree_keeps_children_with_parents_outside_the_crm_workspace() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(
                connection, [parse_definition(context_entity("Session", enabled=True))]
            )
        case = await setup_access_scenario(client, harness)
        records = TaskTestRecords(client, case.admin_headers)
        session = await records.create("Session", name="Session")
        context = [{"objectKey": "Session", "recordId": session}]
        parent = await records.create("Task", name="Session setup", contexts=context)
        await records.create("Task", name="Setup desk", contexts=context, parent=parent)
        elsewhere = await records.create("Task", name="Inbox parent")
        child = await records.create("Task", name="Session review", contexts=context)
        await seed_legacy_task_parent(harness, child, elsewhere)
        response = await client.post(
            "/api/views/Task/table/query",
            headers=case.admin_headers,
            json={
                "taskTreeRoots": True,
                "taskWorkspace": {"kind": "crm", "objectKey": "Session"},
            },
        )
        assert response.is_success, response.text
        expected = {parent, child}
        assert response.json()["total"] == len(expected)
        assert {row["id"] for row in response.json()["items"]} == expected

    run_http_scenario(scenario)
