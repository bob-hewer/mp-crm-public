from __future__ import annotations

import hashlib
import secrets
from http import HTTPStatus
from typing import TYPE_CHECKING
from uuid import uuid4

from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.workers.host import WorkerHost
from tests.execution_support import setup
from tests.test_auth_postgres import run_http_scenario
from tests.test_workflow_runtime_postgres import finish

if TYPE_CHECKING:
    from uuid import UUID

    import httpx

    from tests.test_identity_postgres import IdentityHarness

TOKEN = secrets.token_urlsafe(32)


def definition(actor: UUID, token: str) -> dict[str, object]:
    return {
        "name": "Webhook",
        "trigger": {
            "kind": "webhook",
            "config": {
                "webhook": {
                    "actorId": str(actor),
                    "tokenHash": hashlib.sha256(token.encode()).hexdigest(),
                }
            },
        },
        "graph": {
            "nodes": [
                {"id": "start", "kind": "trigger", "label": "Start"},
                {
                    "id": "end",
                    "kind": "end",
                    "label": "End",
                    "config": {"result": {"$ref": "input.body"}},
                },
            ],
            "edges": [{"source": "start", "target": "end"}],
        },
    }


def test_webhook_auth_replay_conflict_rotation_and_payload_limit() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        workflow = uuid4()
        admin = await harness.container.get(WorkflowAdministration)
        await admin.save(actor.id, workflow, 0, "Webhook", definition(actor.id, TOKEN))
        await admin.publish(actor.id, workflow, 1)
        url = f"/api/workflow-webhooks/{workflow}"
        assert (await client.post(url, json={})).status_code == HTTPStatus.UNAUTHORIZED
        wrong = {"Authorization": f"Bearer {TOKEN}wrong", "Idempotency-Key": "event-1"}
        assert (
            await client.post(url, headers=wrong, json={})
        ).status_code == HTTPStatus.FORBIDDEN
        headers = {"Authorization": f"Bearer {TOKEN}", "Idempotency-Key": "event-1"}
        first = await client.post(url, headers=headers, json={"name": "External"})
        assert first.status_code == HTTPStatus.ACCEPTED, first.text
        replay = await client.post(url, headers=headers, json={"name": "External"})
        assert replay.json()["runId"] == first.json()["runId"]
        assert (
            await client.post(url, headers=headers, json={"name": "Changed"})
        ).status_code == HTTPStatus.CONFLICT
        assert (
            await client.post(url, headers=headers, content=b"x" * 100_001)
        ).status_code == HTTPStatus.REQUEST_ENTITY_TOO_LARGE
        await finish(await harness.container.get(WorkerHost))
        runs = await (await harness.container.get(WorkflowExecutions)).page(
            actor.id, workflow
        )
        assert len(runs) == 1
        assert runs[0]["status"] == "succeeded"
        assert runs[0]["result"] == {"name": "External"}
        assert TOKEN not in str(await admin.get(actor.id, workflow))
        await admin.save(
            actor.id, workflow, 2, "Webhook", definition(actor.id, TOKEN + "rotated")
        )
        await admin.publish(actor.id, workflow, 3)
        assert (
            await client.post(url, headers=headers, json={})
        ).status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)
