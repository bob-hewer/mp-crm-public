from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest

from mp_crm.workers.host import WorkerHost
from tests.execution_support import setup
from tests.test_auth_postgres import create_test_user, login_client, run_http_scenario
from tests.test_workflow_runtime_postgres import definition, finish

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_workflow_http_invocation_history_and_current_authorization() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        workflow_id = uuid4()
        assert (
            await client.get(f"/api/workflows/{workflow_id}/runs")
        ).status_code == HTTPStatus.UNAUTHORIZED
        csrf, _ = await login_client(client)
        await setup(harness)
        headers = {"X-CSRF-Token": csrf}
        root = f"/api/workflows/{workflow_id}"
        saved = await client.post(
            root,
            headers=headers,
            json={"expected_revision": 0, "name": "Example", "draft": definition()},
        )
        assert saved.status_code == HTTPStatus.OK, saved.text
        published = await client.post(
            root + "/publish", headers=headers, json={"expected_revision": 1}
        )
        assert published.status_code == HTTPStatus.OK, published.text
        body = {"idempotencyKey": "http-example", "inputs": {"name": "Example"}}
        assert (
            await client.post(root + "/invoke", json=body)
        ).status_code == HTTPStatus.FORBIDDEN
        injection = await client.post(
            root + "/invoke", headers=headers, json={**body, "actorId": str(uuid4())}
        )
        assert injection.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        response = await client.post(root + "/invoke", headers=headers, json=body)
        assert response.status_code == HTTPStatus.OK, response.text
        run_id = response.json()["id"]
        repeat = await client.post(root + "/invoke", headers=headers, json=body)
        assert repeat.json()["id"] == run_id
        await finish(await harness.container.get(WorkerHost))
        history = await client.get(f"/api/workflow-runs/{run_id}?limit=1")
        assert history.status_code == HTTPStatus.OK, history.text
        assert history.json()["status"] == "succeeded"
        assert history.json()["hasMoreSteps"] is True
        assert history.headers["cache-control"] == "no-store"
        assert (await client.get(root + "/runs")).json()["items"][0]["id"] == run_id
        invalid_retry = await client.post(
            f"/api/workflow-runs/{run_id}/retry",
            headers=headers,
            json={"expectedRevision": history.json()["revision"]},
        )
        assert invalid_retry.status_code == HTTPStatus.CONFLICT
        await create_test_user(client, csrf)
        member_csrf, _ = await login_client(client, "member@example.com")
        assert (
            await client.get(f"/api/workflow-runs/{run_id}")
        ).status_code == HTTPStatus.FORBIDDEN
        denied = await client.post(
            root + "/invoke",
            headers={"X-CSRF-Token": member_csrf},
            json={**body, "idempotencyKey": "member"},
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)


def test_activation_endpoint_requires_csrf_current_revision_and_authoring_rights() -> (
    None
):
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        identity = uuid4()
        root = f"/api/workflows/{identity}"
        csrf, _ = await login_client(client)
        await setup(harness)
        headers = {"X-CSRF-Token": csrf}
        saved = await client.post(
            root,
            headers=headers,
            json={"expected_revision": 0, "name": "Activation", "draft": definition()},
        )
        assert saved.status_code == HTTPStatus.OK, saved.text
        assert saved.json()["active"] is False
        published = await client.post(
            root + "/publish", headers=headers, json={"expected_revision": 1}
        )
        assert published.status_code == HTTPStatus.OK, published.text
        assert published.json()["active"] is True
        payload = {"expected_revision": published.json()["revision"], "active": False}
        assert (
            await client.post(root + "/activation", json=payload)
        ).status_code == HTTPStatus.FORBIDDEN
        invalid = await client.post(
            root + "/activation", headers=headers, json={**payload, "active": "false"}
        )
        assert invalid.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        disabled = await client.post(
            root + "/activation", headers=headers, json=payload
        )
        assert disabled.status_code == HTTPStatus.OK, disabled.text
        assert disabled.json()["active"] is False
        assert (
            disabled.json()["publishedVersionId"]
            == published.json()["publishedVersionId"]
        )
        assert disabled.json()["draft"] == published.json()["draft"]
        assert (
            await client.post(
                root + "/activation", headers=headers, json={**payload, "active": True}
            )
        ).status_code == HTTPStatus.CONFLICT
        await create_test_user(client, csrf)
        member_csrf, _ = await login_client(client, "member@example.com")
        denied = await client.post(
            root + "/activation",
            headers={"X-CSRF-Token": member_csrf},
            json={"expected_revision": disabled.json()["revision"], "active": True},
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)
