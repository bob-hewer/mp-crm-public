"""Exercise the OPS-01 role payload through real group-derived HTTP access."""

from __future__ import annotations

import json
from dataclasses import dataclass
from http import HTTPStatus
from pathlib import Path
from typing import TYPE_CHECKING, cast
from uuid import UUID, uuid4

import pytest

from mp_crm.workers.host import WorkerHost
from tests.test_auth_postgres import (
    COOKIE,
    create_test_user,
    login_client,
    run_http_scenario,
)
from tests.test_workflow_human_postgres import human_definition
from tests.test_workflow_runtime_postgres import finish

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
PERMISSIONS = (
    Path(__file__).resolve().parents[3]
    / "scripts/ci/fixtures/restore-reader-permissions.json"
)


@dataclass(frozen=True)
class RestoreReader:
    admin_id: UUID
    member_id: UUID
    admin_headers: dict[str, str]
    member_headers: dict[str, str]
    role_binding: str
    record_paths: tuple[str, ...]


async def _binding(
    client: httpx.AsyncClient,
    path: str,
    headers: dict[str, str],
    *,
    enabled: bool,
) -> None:
    state = await client.get(path.rsplit("/", 1)[0], headers=headers)
    assert state.status_code == HTTPStatus.OK, state.text
    response = await client.put(
        path,
        headers=headers,
        json={
            "expectedPolicyRevision": state.json()["policyRevision"],
            "enabled": enabled,
        },
    )
    assert response.status_code == HTTPStatus.OK, response.text


async def _reader(client: httpx.AsyncClient) -> RestoreReader:
    csrf, admin = await login_client(client)
    admin_headers = {
        "X-CSRF-Token": csrf,
        "Cookie": f"{COOKIE}={client.cookies[COOKIE]}",
    }
    member = await create_test_user(client, csrf)
    exported = await client.get(
        "/api/admin/configuration/export", headers=admin_headers
    )
    assert exported.status_code == HTTPStatus.OK, exported.text
    bundle = exported.json()["bundle"]
    for key in ("RestoreItem", "RestoreProject"):
        bundle["entities"].append(
            {
                "formatVersion": 2,
                "key": key,
                "titleField": "name",
                "fields": {"name": {"type": "short_text", "required": True}},
            }
        )
    plan = await client.post(
        "/api/admin/configuration/plan", headers=admin_headers, json={"bundle": bundle}
    )
    assert plan.status_code == HTTPStatus.OK, plan.text
    published = await client.post(
        "/api/admin/configuration/publish",
        headers=admin_headers,
        json={
            "bundle": bundle,
            "expectedRevision": plan.json()["baseRevision"],
            "expectedSourceDigest": plan.json()["sourceDigest"],
        },
    )
    assert published.status_code == HTTPStatus.OK, published.text
    paths: list[str] = []
    for key in ("RestoreItem", "RestoreProject"):
        metadata = await client.get(
            f"/api/metadata/objects/{key}", headers=admin_headers
        )
        assert metadata.status_code == HTTPStatus.OK, metadata.text
        record = await client.post(
            f"/api/records/{key}",
            headers=admin_headers,
            json={
                "modelRevision": metadata.json()["modelRevision"],
                "values": {"name": "Persistent record"},
            },
        )
        assert record.status_code == HTTPStatus.CREATED, record.text
        paths.append(f"/api/records/{key}/{record.json()['id']}")
    role = await client.post(
        "/api/iam/roles",
        headers=admin_headers,
        json={"values": {"name": "Restored reader"}},
    )
    assert role.status_code == HTTPStatus.CREATED, role.text
    policy_path = f"/api/iam/roles/{role.json()['id']}/permissions"
    policy = await client.get(policy_path, headers=admin_headers)
    assert policy.status_code == HTTPStatus.OK, policy.text
    permissions = cast(
        "list[dict[str, str]]", json.loads(PERMISSIONS.read_text(encoding="utf-8"))
    )
    saved = await client.put(
        policy_path,
        headers=admin_headers,
        json={
            "expectedPolicyRevision": policy.json()["policyRevision"],
            "permissions": permissions,
        },
    )
    assert saved.status_code == HTTPStatus.OK, saved.text
    group = await client.post(
        "/api/iam/groups",
        headers=admin_headers,
        json={"values": {"name": "Restored team"}},
    )
    assert group.status_code == HTTPStatus.CREATED, group.text
    group_path = f"/api/iam/groups/{group.json()['id']}"
    await _binding(
        client, f"{group_path}/members/{member.id}", admin_headers, enabled=True
    )
    # The standalone drill logs in without forwarding another user's session.
    client.cookies.clear()
    member_csrf, _ = await login_client(client, "member@example.com")
    member_headers = {
        "X-CSRF-Token": member_csrf,
        "Cookie": f"{COOKIE}={client.cookies[COOKIE]}",
    }
    return RestoreReader(
        UUID(admin.id),
        UUID(member.id),
        admin_headers,
        member_headers,
        f"{group_path}/roles/{role.json()['id']}",
        tuple(paths),
    )


def test_restore_reader_fixture_reads_custom_records_without_edit_or_admin() -> None:
    async def scenario(client: httpx.AsyncClient, _harness: IdentityHarness) -> None:
        reader = await _reader(client)
        for path in reader.record_paths:
            denied = await client.get(path, headers=reader.member_headers)
            assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text
        await _binding(client, reader.role_binding, reader.admin_headers, enabled=True)
        for path in reader.record_paths:
            record = await client.get(path, headers=reader.member_headers)
            assert record.status_code == HTTPStatus.OK, record.text
            assert record.json()["values"]["name"] == "Persistent record"
            denied = await client.patch(
                path,
                headers=reader.member_headers,
                json={
                    "modelRevision": record.json()["modelRevision"],
                    "expectedVersion": record.json()["version"],
                    "values": {"name": "Not permitted"},
                },
            )
            assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text
        denied = await client.get("/api/iam/roles", headers=reader.member_headers)
        assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text
        await _binding(client, reader.role_binding, reader.admin_headers, enabled=False)
        for path in reader.record_paths:
            denied = await client.get(path, headers=reader.member_headers)
            assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text

    run_http_scenario(scenario)


def test_restore_reader_fixture_resumes_only_its_assigned_workflow() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        reader = await _reader(client)
        run_paths: list[str] = []
        for assignee in (reader.member_id, reader.admin_id):
            workflow_path = f"/api/workflows/{uuid4()}"
            saved = await client.post(
                workflow_path,
                headers=reader.admin_headers,
                json={
                    "expected_revision": 0,
                    "name": "Restored human decision",
                    "draft": human_definition(assignee),
                },
            )
            assert saved.status_code == HTTPStatus.OK, saved.text
            published = await client.post(
                f"{workflow_path}/publish",
                headers=reader.admin_headers,
                json={"expected_revision": 1},
            )
            assert published.status_code == HTTPStatus.OK, published.text
            run = await client.post(
                f"{workflow_path}/invoke",
                headers=reader.admin_headers,
                json={"idempotencyKey": f"restore-{assignee}", "inputs": {}},
            )
            assert run.status_code == HTTPStatus.OK, run.text
            run_paths.append(f"/api/workflow-runs/{run.json()['id']}")
        await finish(await harness.container.get(WorkerHost))
        denied = await client.get("/api/workflow-tasks", headers=reader.member_headers)
        assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text
        await _binding(client, reader.role_binding, reader.admin_headers, enabled=True)
        inbox = await client.get("/api/workflow-tasks", headers=reader.member_headers)
        assert inbox.status_code == HTTPStatus.OK, inbox.text
        [task] = inbox.json()["items"]
        assert run_paths[0].endswith(task["runId"])
        details = await client.get(
            f"/api/workflow-tasks/{task['id']}", headers=reader.member_headers
        )
        assert details.status_code == HTTPStatus.OK, details.text
        record = await client.get(
            f"/api/records/Task/{task['id']}", headers=reader.member_headers
        )
        assert record.status_code == HTTPStatus.OK, record.text
        denied = await client.patch(
            f"/api/records/Task/{task['id']}",
            headers=reader.member_headers,
            json={
                "modelRevision": record.json()["modelRevision"],
                "expectedVersion": record.json()["version"],
                "values": {"name": "Not permitted"},
            },
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text
        other = await client.get("/api/workflow-tasks", headers=reader.admin_headers)
        assert other.status_code == HTTPStatus.OK, other.text
        [other_task] = other.json()["items"]
        denied = await client.post(
            f"/api/workflow-tasks/{other_task['id']}/resolve",
            headers=reader.member_headers,
            json={"response": {"approved": True}},
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text
        resolved = await client.post(
            f"/api/workflow-tasks/{task['id']}/resolve",
            headers=reader.member_headers,
            json={"response": {"approved": True}},
        )
        assert resolved.status_code == HTTPStatus.OK, resolved.text
        assert resolved.json()["status"] == "completed"
        await finish(await harness.container.get(WorkerHost))
        completed = await client.get(run_paths[0], headers=reader.admin_headers)
        assert completed.status_code == HTTPStatus.OK, completed.text
        assert completed.json()["status"] == "succeeded"
        assert completed.json()["result"] == {"approved": True, "comment": ""}
        other_run = await client.get(run_paths[1], headers=reader.admin_headers)
        assert other_run.status_code == HTTPStatus.OK, other_run.text
        assert other_run.json()["status"] == "waiting"
        inbox = await client.get("/api/workflow-tasks", headers=reader.member_headers)
        assert inbox.status_code == HTTPStatus.OK, inbox.text
        assert inbox.json()["items"] == []

    run_http_scenario(scenario)
