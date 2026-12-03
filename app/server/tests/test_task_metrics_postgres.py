"""Check chart columns and live drill-down use identical task row predicates."""

from __future__ import annotations

from datetime import datetime
from http import HTTPStatus
from typing import TYPE_CHECKING
from uuid import UUID, uuid4

import pytest
from sqlalchemy import update

from mp_crm.core.access.models import Permission
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.core.workflows.human import WorkflowHumanTasks
from mp_crm.records.registry import Registry
from mp_crm.records.storage import identity_table, record_table
from mp_crm.workers.host import WorkerHost
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_task_deadline_postgres import TaskTestRecords
from tests.test_task_distribution_postgres import create_test_board
from tests.test_workflow_human_postgres import human_definition
from tests.test_workflow_runtime_postgres import finish

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness
pytestmark = pytest.mark.integration
METRIC = "/api/analytics/Task/planning-metric"


def test_overdue_fallback_and_blocking_edges_obey_row_access() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(
            harness,
            case,
            Permission("Task", "read", "all"),
            Permission("TaskList", "read", "all"),
        )
        await assign_test_role(harness, case)
        admin = TaskTestRecords(client, case.admin_headers)
        hidden = await admin.create("TaskList", name="Private", isPrivate=True)
        private = await admin.create(
            "Task", name="Hidden", lists=[hidden], dueAt="2026-10-01T12:00:00Z"
        )
        overdue = await admin.create("Task", name="Late", dueAt="2026-10-02T12:00:00Z")
        fallback = await admin.create(
            "Task", name="Work", scheduledEndAt="2026-10-02T12:00:00Z"
        )
        await admin.create(
            "Task",
            name="Approved later",
            scheduledEndAt="2026-10-02T12:00:00Z",
            dueAt="2026-12-01T00:00:00Z",
        )
        await admin.create("Task", name="No dates", predecessors=[private])
        blocked = await admin.create("Task", name="Waiting", predecessors=[overdue])

        async def check(metric: str, expected: set[str]) -> None:
            chart = await client.post(
                METRIC,
                headers=case.member_headers,
                json={"metric": metric, "asOf": "2026-11-01T00:00:00Z"},
            )
            assert chart.status_code == HTTPStatus.OK, chart.text
            point = chart.json()["items"][0]
            rows = await client.post(
                "/api/records/Task/query",
                headers=case.member_headers,
                json={"filters": point["filters"]},
            )
            assert rows.status_code == HTTPStatus.OK, rows.text
            assert {r["id"] for r in rows.json()["items"]} == expected
            assert point["value"] == len(expected)

        await check("overdue", {overdue, fallback})
        await check("blocked", {blocked})
        await admin.patch("Task", overdue, completed=True)
        await check("blocked", set())
        await check("waiting", set())
        await permission_rules(
            harness,
            case,
            Permission("Task", "read", "all"),
            Permission("Task", "read", "denied", "dueAt"),
        )
        refused = await client.post(
            METRIC, headers=case.member_headers, json={"metric": "overdue"}
        )
        assert refused.status_code == HTTPStatus.FORBIDDEN, refused.text

    run_http_scenario(scenario)


def test_monthly_flow_clips_local_boundaries_and_rechecks_access() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(
            harness,
            case,
            Permission("Task", "read", "all"),
            Permission("TaskList", "read", "all"),
        )
        await assign_test_role(harness, case)
        admin = TaskTestRecords(client, case.admin_headers)
        tasks = [
            await admin.create("Task", name="Music " + str(i), completed=True)
            for i in range(4)
        ]
        await admin.create("Task", name="Other", completed=True)
        stamps = [
            "2026-10-31T20:59:59Z",
            "2026-10-31T21:00:00Z",
            "2026-11-30T20:59:59Z",
            "2026-11-30T21:00:00Z",
        ]
        registry = await harness.container.get(Registry)
        async with harness.database.engine.begin() as connection:
            table = record_table(await registry.get(connection, "Task"))
            for task, raw in zip(tasks, stamps, strict=True):
                stamp = datetime.fromisoformat(raw)
                await connection.execute(
                    update(identity_table)
                    .where(identity_table.c.id == UUID(task))
                    .values(created_at=stamp)
                )
                await connection.execute(
                    update(table)
                    .where(table.c.record_id == UUID(task))
                    .values(completedAt=stamp)
                )
        spec = {
            "startAt": "2026-10-30T00:00:00Z",
            "endAt": "2026-12-02T00:00:00Z",
            "timeZone": "Europe/Moscow",
            "bucket": "month",
            "filters": [{"field": "name", "op": "starts_with", "value": "Music"}],
        }
        # Replay the complete twenty-condition preset together with the widget
        # conditions through the ordinary bounded list request.
        spec["filters"] = [
            {"field": "name", "op": "starts_with", "value": "Music"} for _ in range(20)
        ]
        november_filters: list[object] = []
        for metric in ("arrived", "completed"):
            chart = await client.post(
                METRIC, headers=case.member_headers, json={**spec, "metric": metric}
            )
            assert chart.status_code == HTTPStatus.OK, chart.text
            assert [p["value"] for p in chart.json()["items"]] == [1, 2, 1]
            point = chart.json()["items"][1]
            assert point["group"] == "2026-11-01"
            november_filters = point["filters"]
            rows = await client.post(
                "/api/records/Task/query",
                headers=case.member_headers,
                json={"filters": november_filters},
            )
            assert rows.status_code == HTTPStatus.OK, rows.text
            assert {r["id"] for r in rows.json()["items"]} == set(tasks[1:3])
        private = await admin.create("TaskList", name="Changed access", isPrivate=True)
        await admin.patch("Task", tasks[2], lists=[private])
        reopened = await client.post(
            "/api/records/Task/query",
            headers=case.member_headers,
            json={"filters": november_filters},
        )
        assert reopened.status_code == HTTPStatus.OK, reopened.text
        assert [r["id"] for r in reopened.json()["items"]] == [tasks[1]]

    run_http_scenario(scenario)


def test_resource_session_transition_opens_approval_and_notifies_reviewer() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(
            harness,
            case,
            Permission("Task", "read", "all"),
            Permission("TaskList", "read", "all"),
        )
        await assign_test_role(harness, case)
        admin = TaskTestRecords(client, case.admin_headers)
        listing = await admin.create("TaskList", name="Production", bookingEnabled=True)
        board_id, stage_id = await create_test_board(
            client, case.admin_headers, listing
        )
        section = await admin.create("ResourceSection", name="Studios", kind="place")
        studio = await admin.create("PlanningResource", name="Room A", section=section)
        catalog = (
            await client.get("/api/task-planning/resources", headers=case.admin_headers)
        ).json()
        times = {"startAt": "2037-11-06T13:00:00Z", "endAt": "2037-11-06T15:00:00Z"}
        session = await client.post(
            "/api/task-planning/reservations",
            headers=case.admin_headers,
            json={
                **times,
                "title": "Recording session",
                "newTask": {"name": "Review the mix", "listId": listing},
                "standalone": False,
                "allocations": [{**times, "targetId": studio, "quantity": 1}],
                "modelRevisions": catalog["modelRevisions"],
                "expectedVersions": {
                    studio: (await admin.get("PlanningResource", studio))["version"]
                },
            },
        )
        assert session.status_code == HTTPStatus.OK, session.text
        task = session.json()["taskId"]
        calendar = await client.post(
            "/api/task-planning/resource-calendar/query",
            headers=case.admin_headers,
            json={**times, "targetIds": [studio]},
        )
        assert calendar.json()["slots"][0]["taskId"] == task
        workflow_id = uuid4()
        definition = human_definition(case.member_id)
        definition["trigger"] = {
            "kind": "update",
            "object_key": "Task",
            "config": {
                "event": {
                    "fields": ["stageId"],
                    "filters": [
                        {"field": "name", "op": "eq", "value": "Review the mix"}
                    ],
                }
            },
        }
        workflows = await harness.container.get(WorkflowAdministration)
        await workflows.save(
            case.admin_id, workflow_id, 0, "Task stage review", definition
        )
        await workflows.publish(case.admin_id, workflow_id, 1)
        row = await admin.get("Task", task)
        placed = await client.post(
            f"/api/records/Task/{task}/distribute",
            headers=case.admin_headers,
            json={
                "listId": listing,
                "boardId": board_id,
                "stageId": stage_id,
                "typeId": "meeting",
                "expectedVersion": row["version"],
                "modelRevision": row["modelRevision"],
            },
        )
        assert placed.status_code == HTTPStatus.OK, placed.text
        await finish(await harness.container.get(WorkerHost))
        runs = await (await harness.container.get(WorkflowExecutions)).page(
            case.admin_id, workflow_id
        )
        assert len(runs) == 1
        assert runs[0]["status"] == "waiting"
        pending = await (await harness.container.get(WorkflowHumanTasks)).pending(
            case.member_id
        )
        assert len(pending) == 1
        assert str(pending[0].run_id) == str(runs[0]["id"])
        wait_id = str(pending[0].id)
        center = await client.get("/api/notifications", headers=case.member_headers)
        assert center.status_code == HTTPStatus.OK, center.text
        assert any(
            item["payload"].get("taskId") == wait_id for item in center.json()["items"]
        )
        chart = await client.post(
            METRIC, headers=case.member_headers, json={"metric": "waiting"}
        )
        assert chart.status_code == HTTPStatus.OK, chart.text
        bar = chart.json()["items"][0]
        assert bar["value"] == 1
        rows = await client.post(
            "/api/records/Task/query",
            headers=case.member_headers,
            json={"filters": bar["filters"]},
        )
        assert [item["id"] for item in rows.json()["items"]] == [wait_id]

    run_http_scenario(scenario)
