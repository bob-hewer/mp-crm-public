from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING
from uuid import UUID, uuid4

import pytest

from mp_crm.core.access.models import Permission
from mp_crm.core.access.role_policies import RolePolicies
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.workers.host import WorkerHost
from tests.execution_support import OBJECT, setup
from tests.test_access_postgres import current_policy_revision
from tests.test_auth_postgres import create_test_user, login_client, run_http_scenario
from tests.test_workflow_human_postgres import grant_task_workspace, human_definition
from tests.test_workflow_runtime_postgres import finish

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_order_approval_disappears_from_both_inboxes_after_module_revocation() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, _ = await login_client(client)
        actor, order = await setup(harness)
        member = await create_test_user(client, csrf)
        role = await grant_task_workspace(harness, actor.id, UUID(member.id))
        policies = await harness.container.get(RolePolicies)

        async def grant(module: str) -> None:
            await policies.replace(
                actor.id,
                role,
                await current_policy_revision(harness),
                (
                    Permission("Task", "read", "own"),
                    Permission(OBJECT, "read", "all"),
                    Permission(f"$admin.{module}", "read", "all"),
                ),
            )

        await grant("crm")
        definition = human_definition(UUID(member.id))
        definition["trigger"] = {"kind": "action", "object_key": OBJECT}
        workflow = uuid4()
        admin = await harness.container.get(WorkflowAdministration)
        await admin.save(actor.id, workflow, 0, "Order approval", definition)
        await admin.publish(actor.id, workflow, 1)
        runs = await harness.container.get(WorkflowExecutions)
        await runs.invoke(
            actor.id,
            workflow,
            "order-wait",
            {"objectKey": OBJECT, "recordId": str(order.id)},
        )
        await finish(await harness.container.get(WorkerHost))
        token, _ = await login_client(client, "member@example.com")
        headers = {"X-CSRF-Token": token}
        inbox = await client.get("/api/workflow-tasks")
        [approval] = inbox.json()["items"]
        await grant("tasks")
        assert (await client.get("/api/workflow-tasks")).json()["items"] == []
        task_id = approval["id"]
        assert (
            await client.get(f"/api/records/Task/{task_id}")
        ).status_code == HTTPStatus.NOT_FOUND
        denied = await client.post(
            f"/api/workflow-tasks/{task_id}/resolve",
            headers=headers,
            json={"response": {"approved": True}},
        )
        assert denied.status_code == HTTPStatus.NOT_FOUND, denied.text

    run_http_scenario(scenario)


def test_human_inbox_session_csrf_and_assignment() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        assert (
            await client.get("/api/workflow-tasks")
        ).status_code == HTTPStatus.UNAUTHORIZED
        csrf, _ = await login_client(client)
        actor, _ = await setup(harness)
        member = await create_test_user(client, csrf)
        admin = await harness.container.get(WorkflowAdministration)
        runs = await harness.container.get(WorkflowExecutions)
        workflow_id = uuid4()
        await admin.save(
            actor.id, workflow_id, 0, "Human", human_definition(UUID(member.id))
        )
        await admin.publish(actor.id, workflow_id, 1)
        run = await runs.invoke(actor.id, workflow_id, "http-human", {})
        await finish(await harness.container.get(WorkerHost))
        assert (await client.get("/api/workflow-tasks")).json()["items"] == []
        member_csrf, _ = await login_client(client, "member@example.com")
        inbox = await client.get("/api/workflow-tasks")
        assert inbox.status_code == HTTPStatus.FORBIDDEN
        await grant_task_workspace(harness, actor.id, UUID(member.id))
        inbox = await client.get("/api/workflow-tasks")
        assert inbox.status_code == HTTPStatus.OK
        assert inbox.headers["cache-control"] == "no-store"
        task_id = inbox.json()["items"][0]["id"]
        url = f"/api/workflow-tasks/{task_id}/resolve"
        body = {"response": {"approved": True}}
        assert (await client.post(url, json=body)).status_code == HTTPStatus.FORBIDDEN
        response = await client.post(
            url, headers={"X-CSRF-Token": member_csrf}, json=body
        )
        assert response.status_code == HTTPStatus.OK, response.text
        assert response.json()["status"] == "completed"
        assert (await client.get("/api/workflow-tasks")).json()["items"] == []
        await finish(await harness.container.get(WorkerHost))
        assert (await runs.get(actor.id, run.id))["result"] == {
            "approved": True,
            "comment": "",
        }

    run_http_scenario(scenario)
