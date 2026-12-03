"""Private list membership is enforced before pagination and relation projection."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from http import HTTPStatus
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


def test_revoke_crm_in_active_session_hides_nested_tasks_in_shared_list() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(
                connection,
                [parse_definition(context_entity("OrderContext", enabled=True))],
            )
        records = TaskTestRecords(client, case.admin_headers)
        order = await records.create("OrderContext", name="Production")
        shared = await records.create("TaskList", name="Common list")
        parent = await records.create(
            "Task",
            name="Order task",
            contexts=[{"objectKey": "OrderContext", "recordId": order}],
        )
        child = await records.create("Task", name="Order child", lists=[shared])
        await seed_legacy_task_parent(harness, child, parent)
        personal = await records.create("Task", name="Ordinary", lists=[shared])
        rules = (Permission("*", "read", "all"),)
        await permission_rules(
            harness, case, *rules, Permission("$admin.crm", "read", "all")
        )
        await assign_test_role(harness, case)
        headers = case.member_headers
        for key, item in (("OrderContext", order), ("Task", parent), ("Task", child)):
            assert (
                await client.get(f"/api/records/{key}/{item}", headers=headers)
            ).is_success
        await permission_rules(
            harness,
            case,
            Permission("Task", "read", "all"),
            Permission("$admin.crm", "read", "all"),
        )
        denied_child = await client.get(f"/api/records/Task/{child}", headers=headers)
        assert denied_child.status_code == HTTPStatus.NOT_FOUND, denied_child.text
        await permission_rules(
            harness, case, *rules, Permission("$admin.tasks", "read", "all")
        )
        for key, item in (("OrderContext", order), ("Task", parent), ("Task", child)):
            denied = await client.get(f"/api/records/{key}/{item}", headers=headers)
            assert denied.status_code in {HTTPStatus.NOT_FOUND, HTTPStatus.FORBIDDEN}, (
                denied.text
            )
        page = await client.post("/api/records/Task/query", headers=headers, json={})
        assert [row["id"] for row in page.json()["items"]] == [personal], page.text
        count = await client.post("/api/records/Task/count", headers=headers, json={})
        assert count.json() == {"count": 1}

    run_http_scenario(scenario)


async def _verify_presentations(
    client: httpx.AsyncClient, headers: dict[str, str], public_task: str
) -> None:
    today = datetime.now(UTC).replace(hour=0, minute=0, second=0, microsecond=0)
    calendar = await client.post(
        "/api/views/Task/calendar/query",
        headers=headers,
        json={
            "start": today.isoformat(),
            "endExclusive": (today + timedelta(days=2)).isoformat(),
            "mapping": {"startField": "dueAt", "point": True},
        },
    )
    assert calendar.status_code == HTTPStatus.OK, calendar.text
    events = calendar.json()["events"]
    assert [item["recordId"] for item in events] == [public_task]
    assert events[0].get("endExclusive") is None
    metadata = await client.get("/api/metadata/objects/Task", headers=headers)
    assert metadata.status_code == HTTPStatus.OK, metadata.text
    new_due = (today + timedelta(hours=12)).isoformat()
    rescheduled = await client.post(
        f"/api/views/Task/calendar/{public_task}/reschedule",
        headers=headers,
        json={
            "expectedVersion": events[0]["recordVersion"],
            "modelRevision": metadata.json()["modelRevision"],
            "start": new_due,
            "endExclusive": new_due,
            "mapping": {"startField": "dueAt", "point": True},
        },
    )
    assert rescheduled.status_code == HTTPStatus.OK, rescheduled.text
    assert rescheduled.json()["values"]["dueAt"] == new_due.replace("+00:00", "Z")
    metric = await client.post(
        "/api/analytics/Task/aggregate", headers=headers, json={}
    )
    assert metric.status_code == HTTPStatus.OK, metric.text
    assert metric.json()["items"][0]["rows"] == 1


def test_private_task_is_excluded_even_with_all_scope_and_public_membership() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(
            harness,
            case,
            Permission("Task", "read", "all"),
            Permission("Task", "update", "all"),
            Permission("TaskList", "read", "all"),
        )
        await assign_test_role(harness, case)
        owner, other = case.admin_headers, case.member_headers

        async def create(key: str, values: dict[str, object]) -> str:
            metadata = await client.get(f"/api/metadata/objects/{key}", headers=owner)
            assert metadata.status_code == HTTPStatus.OK, metadata.text
            response = await client.post(
                f"/api/records/{key}",
                headers=owner,
                json={
                    "modelRevision": metadata.json()["modelRevision"],
                    "values": values,
                },
            )
            assert response.status_code == HTTPStatus.CREATED, response.text
            return str(response.json()["id"])

        public = await create("TaskList", {"name": "Public rehearsal list"})
        private = await create("TaskList", {"name": "Private notes", "isPrivate": True})
        due = (datetime.now(UTC) + timedelta(hours=1)).isoformat()
        private_task = await create(
            "Task",
            {
                "name": "Confidential rehearsals",
                "lists": [private],
                "dueAt": due,
                "completed": True,
            },
        )
        public_task = await create(
            "Task",
            {"name": "Rehearsals", "lists": [public], "dueAt": due, "completed": True},
        )

        for key, record_id in (("TaskList", private), ("Task", private_task)):
            path = f"/api/records/{key}/{record_id}"
            allowed = await client.get(path, headers=owner)
            assert allowed.status_code == HTTPStatus.OK, allowed.text
            denied = await client.get(path, headers=other)
            assert denied.status_code == HTTPStatus.NOT_FOUND, denied.text
        result = await client.post(
            "/api/records/Task/query",
            headers=other,
            json={"search": "Rehearsals", "limit": 1},
        )
        assert result.status_code == HTTPStatus.OK, result.text
        assert result.json()["total"] == 1
        assert [item["id"] for item in result.json()["items"]] == [public_task]
        counted = await client.post("/api/records/Task/count", headers=other, json={})
        assert counted.status_code == HTTPStatus.OK, counted.text
        assert counted.json() == {"count": 1}
        related = await client.post(
            "/api/relations/Task/lists/query",
            headers=other,
            json={
                "anchor": {"objectKey": "TaskList", "recordId": public},
                "direction": "reverse",
                "query": {},
            },
        )
        assert related.status_code == HTTPStatus.OK, related.text
        assert related.json()["total"] == 1
        assert [item["id"] for item in related.json()["items"]] == [public_task]
        await _verify_presentations(client, other, public_task)

    run_http_scenario(scenario)
