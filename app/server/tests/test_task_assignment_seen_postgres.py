"""Inbox retains newly assigned tasks until their current assignment is viewed."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING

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


def test_inbox_acknowledges_only_the_current_assignees_displayed_version() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(harness, case, Permission("Task", "read", "all"))
        await assign_test_role(harness, case)
        admin = TaskTestRecords(client, case.admin_headers)
        member = TaskTestRecords(client, case.member_headers)
        listing = await admin.create("TaskList", name="Assigned tasks")
        task = await admin.create(
            "Task", name="Read the score", assignee=str(case.member_id), lists=[listing]
        )
        unlisted = await admin.create(
            "Task", name="Still in Inbox", assignee=str(case.member_id)
        )

        async def inbox() -> set[str]:
            response = await client.post(
                "/api/records/Task/query",
                headers=member.headers,
                json={"taskWorkspace": {"kind": "inbox"}},
            )
            assert response.status_code == HTTPStatus.OK, response.text
            return {str(item["id"]) for item in response.json()["items"]}

        async def seen(
            task_id: str, record: dict[str, object], headers: dict[str, str]
        ) -> bool:
            response = await client.post(
                f"/api/records/Task/{task_id}/assignment-seen",
                headers=headers,
                json={
                    "expectedVersion": record["version"],
                    "modelRevision": record["modelRevision"],
                },
            )
            assert response.status_code == HTTPStatus.OK, response.text
            return response.json()["changed"] is True

        assert await inbox() == {task, unlisted}
        initial = await member.get("Task", task)
        assert await inbox() == {
            task,
            unlisted,
        }  # Preloading a record never acknowledges it.
        assert not await seen(task, initial, admin.headers)
        assert await seen(task, initial, member.headers)
        assert not await seen(task, initial, member.headers)
        assert await inbox() == {unlisted}
        assert await seen(unlisted, await member.get("Task", unlisted), member.headers)
        assert await inbox() == {unlisted}

        await admin.patch("Task", task, assignee=str(case.admin_id))
        await admin.patch("Task", task, assignee=str(case.member_id))
        assert await inbox() == {task, unlisted}
        assert not await seen(task, initial, member.headers)
        assert await seen(task, await member.get("Task", task), member.headers)
        assert await inbox() == {unlisted}

    run_http_scenario(scenario)
