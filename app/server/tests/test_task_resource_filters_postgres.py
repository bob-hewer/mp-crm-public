"""CRM queries and workflow operands share effective task-resource membership."""

from __future__ import annotations

from typing import TYPE_CHECKING
from uuid import UUID, uuid4

import pytest

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.models import Permission
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.records.condition_evaluator import ConditionEvaluator
from mp_crm.records.filter_matcher import ConditionContext
from mp_crm.records.filters import parse_filters
from mp_crm.records.reader import RecordReader
from mp_crm.workers.host import WorkerHost
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_booking_schedule_postgres import Sessions
from tests.test_workflow_runtime_postgres import finish

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


async def automatic_task(sessions: Sessions) -> tuple[str, str]:
    client, headers, records = sessions.client, sessions.headers, sessions.records
    owner = await records.create("TaskList", name="Production")
    board = str(uuid4())
    configured = await client.put(
        f"/api/task-planning/lists/{owner}/boards",
        headers=headers,
        json={
            "expectedRevision": 0,
            "listResourceIds": [sessions.room],
            "boards": [
                {
                    "id": board,
                    "key": "studio",
                    "name": "Studio",
                    "allowedTypeIds": ["task"],
                    "autoResourceIds": [sessions.room],
                }
            ],
        },
    )
    assert configured.is_success, configured.text
    automatic = await records.create("Task", name="Automatic", lists=[owner])
    row = await records.get("Task", automatic)
    moved = await client.post(
        f"/api/records/Task/{automatic}/distribute",
        headers=headers,
        json={
            "listId": owner,
            "boardId": board,
            "expectedVersion": row["version"],
            "modelRevision": row["modelRevision"],
        },
    )
    assert moved.is_success, moved.text
    return automatic, board


async def publish_resource_filter(
    harness: IdentityHarness, actor: UUID, payload: dict[str, object]
) -> UUID:
    workflow_id = uuid4()
    workflows = await harness.container.get(WorkflowAdministration)
    await workflows.save(
        actor,
        workflow_id,
        0,
        "Resource condition",
        {
            "name": "Resource condition",
            "trigger": {
                "kind": "update",
                "object_key": "Task",
                "config": {"event": {"fields": ["name"], "filters": [payload]}},
            },
            "graph": {
                "nodes": [{"id": "start", "kind": "trigger", "label": "Start"}],
                "edges": [],
            },
        },
    )
    await workflows.publish(actor, workflow_id, 1)
    return workflow_id


def test_effective_task_resources_query_and_workflow() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        headers = case.admin_headers
        sessions = await Sessions.create(client, headers)
        records = sessions.records
        booked = await records.create("Task", name="Session only")
        booking = await sessions.reserve(5, 10, 11, booked)
        requested = await records.create(
            "Task", name="Requested", requestedResources=[sessions.room]
        )
        ordinary = await records.create("Task", name="No resources")
        automatic, board = await automatic_task(sessions)
        reference = {"objectKey": "PlanningResource", "recordId": sessions.room}

        def condition(operator: str) -> dict[str, object]:
            return {"field": "requestedResources", "op": operator, "value": reference}

        async def filtered(operator: str) -> set[str]:
            result = await client.post(
                "/api/records/Task/query",
                headers=headers,
                json={"filters": [condition(operator)]},
            )
            assert result.is_success, result.text
            return {record["id"] for record in result.json()["items"]}

        assert await filtered("has_task_resource") == {requested, booked, automatic}
        assert await filtered("has") == {requested}
        assert ordinary in await filtered("not_has_task_resource")
        metadata = await client.get("/api/metadata/objects/Task", headers=headers)
        operators = {
            row["key"]: row["filterOperators"] for row in metadata.json()["fields"]
        }
        assert "has_task_resource" in operators["requestedResources"]
        assert "not_has_task_resource" in operators["requestedPerformers"]
        assert "has_task_resource" not in operators["lists"]
        payload = condition("has_task_resource")
        await permission_rules(
            harness,
            case,
            Permission("$admin.tasks", "read", "all"),
            Permission("Task", "read", "all"),
            Permission("PlanningResource", "read", "all"),
        )
        await assign_test_role(harness, case)
        member = await client.post(
            "/api/records/Task/query",
            headers=case.member_headers,
            json={"filters": [payload]},
        )
        assert member.is_success, member.text
        assert {row["id"] for row in member.json()["items"]} == {requested, automatic}
        async with harness.container() as scope:
            auth = await scope.get(RecordAuthorization)
            uow = await scope.get(IUnitOfWork)
            decision = await uow.execute(
                lambda: auth.resolve(case.admin_id, "Task"), read=True
            )
            reader = await scope.get(RecordReader)
            (parsed,) = parse_filters([payload], decision.definition)
            for task, values, matches in [
                (booked, {}, True),
                (ordinary, {}, False),
                (None, {"boardId": board}, True),
            ]:
                evaluator = ConditionEvaluator(
                    reader,
                    decision,
                    dict(values),
                    ConditionContext(
                        record_id=UUID(task) if task else None, object_key="Task"
                    ),
                )
                assert await evaluator.matches(payload, parsed) is matches
        workflow_id = await publish_resource_filter(harness, case.admin_id, payload)
        await records.patch("Task", ordinary, name="Unbooked update")
        await records.patch("Task", booked, name="Booked update")
        await finish(await harness.container.get(WorkerHost))
        runs = await (await harness.container.get(WorkflowExecutions)).page(
            case.admin_id, workflow_id
        )
        assert len(runs) == 1
        assert runs[0]["status"] == "succeeded"
        path = f"/api/task-planning/reservations/{booking}"
        current = (await client.get(path, headers=headers)).json()
        removed = await client.request(
            "DELETE",
            path,
            headers=headers,
            json={
                "expectedVersions": current["expectedVersions"],
                "modelRevisions": sessions.revisions,
            },
        )
        assert removed.is_success, removed.text
        assert await filtered("has_task_resource") == {requested, automatic}

    run_http_scenario(scenario, timeout=120)
