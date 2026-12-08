"""Operator endpoints and a separate worker process, against disposable PostgreSQL."""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from uuid import UUID, uuid4

import pytest
from sqlalchemy import func, select

from mp_crm.core.execution.durable_jobs import DurableJobs
from mp_crm.core.execution.models import HandlerKey, JobRequest
from mp_crm.orm.execution.tables import jobs
from mp_crm.records.definitions import parse_definition
from mp_crm.records.schema import SchemaApplier
from mp_crm.workers.host import WorkerHost
from tests.execution_support import (
    context,
    document,
    next_job,
    request,
    setup,
    update_payload,
)
from tests.test_access_postgres import (
    BUSINESS,
    assign_test_role,
    permission_rules,
    permit_test_user,
    setup_access_scenario,
)
from tests.test_auth_postgres import create_test_user, login_client, run_http_scenario
from tests.test_relations_postgres import (
    RelationTestMutation,
    change_test_record,
    create_test_record,
    prepare_test_records,
)

EXPECTED_LINK_EVENTS = 2


if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_selected_field_rebuild_http_contract_and_retry() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, _ = await login_client(client)
        await setup(harness, calculations=True)
        body = {
            "objectKey": "ExecutionItem",
            "fieldKey": "doubled",
            "runAutomations": False,
            "idempotencyKey": str(uuid4()),
        }
        path = "/api/operations/jobs/calculation-rebuilds"
        headers = {"X-CSRF-Token": csrf}
        assert (await client.post(path, json=body)).status_code == HTTPStatus.FORBIDDEN
        assert (
            await client.post(
                path, json=body | {"runAutomations": "false"}, headers=headers
            )
        ).status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        assert (
            await client.post(path, json=body | {"force": True}, headers=headers)
        ).status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        response = await client.post(path, json=body, headers=headers)
        assert response.status_code == HTTPStatus.OK, response.text
        job = response.json()["job"]
        repeated = await client.post(path, json=body, headers=headers)
        assert repeated.json()["created"] is False
        assert repeated.json()["job"]["id"] == job["id"]
        cancelled = await client.post(
            f"/api/operations/jobs/{job['id']}/cancel",
            json={"expectedVersion": job["version"]},
            headers=headers,
        )
        assert cancelled.status_code == HTTPStatus.OK
        retry_path = f"/api/operations/jobs/{job['id']}/retry"
        assert (
            await client.post(
                retry_path, json={"expectedVersion": job["version"]}, headers=headers
            )
        ).status_code == HTTPStatus.CONFLICT
        resumed = await client.post(
            retry_path,
            json={"expectedVersion": cancelled.json()["version"]},
            headers=headers,
        )
        assert resumed.status_code == HTTPStatus.OK, resumed.text
        assert (
            await next_job((await harness.container.get(WorkerHost)).once)
        ).status == "succeeded"
        current = await client.get(f"/api/operations/jobs/{job['id']}")
        assert current.json()["progress"] == {"processed": 1, "total": 1}
        await create_test_user(client, csrf)
        member_csrf, _ = await login_client(client, "member@example.com")
        assert (
            await client.post(
                path,
                json=body | {"idempotencyKey": str(uuid4())},
                headers={"X-CSRF-Token": member_csrf},
            )
        ).status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)


def test_generated_field_fill_accepts_only_published_generated_fields() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, _ = await login_client(client)
        _, item = await setup(harness)
        path = "/api/operations/jobs/generated-field-fills"
        body = {
            "objectKey": item.object_key,
            "fieldKey": "name",
            "idempotencyKey": "fill-name",
        }
        assert (await client.post(path, json=body)).status_code == HTTPStatus.FORBIDDEN
        headers = {"X-CSRF-Token": csrf}
        injected = await client.post(path, headers=headers, json=body | {"force": True})
        assert injected.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        ordinary = await client.post(path, headers=headers, json=body)
        assert ordinary.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        missing = await client.post(
            path, headers=headers, json=body | {"fieldKey": "pending"}
        )
        assert missing.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        await create_test_user(client, csrf)
        member_csrf, _ = await login_client(client, "member@example.com")
        denied = await client.post(
            path, headers={"X-CSRF-Token": member_csrf}, json=body
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN
        async with harness.database.engine.connect() as connection:
            assert await connection.scalar(select(func.count()).select_from(jobs)) == 0

    run_http_scenario(scenario)


def test_generated_field_fill_keeps_creation_order_and_existing_values(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    uuid_version = 7
    monkeypatch.setattr("mp_crm.workers.generated_field_fill.BATCH_SIZE", 1)

    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, _ = await login_client(client)
        _, oldest = await setup(harness)
        records_path = f"/api/records/{oldest.object_key}"
        headers = {"X-CSRF-Token": csrf}
        second = await client.post(
            records_path,
            headers=headers,
            json={"modelRevision": oldest.model_revision, "values": {"name": "Second"}},
        )
        assert second.status_code == HTTPStatus.CREATED, second.text
        fields = cast("dict[str, object]", document()["fields"])
        fields |= {
            "sequence": {
                "type": "auto_number",
                "config": {
                    "prefix": "PRJ-",
                    "digits": 6,
                    "start": 84,
                    "suffix": "-Test",
                },
            },
            "externalId": {"type": "uuid", "config": {"version": uuid_version}},
        }
        definition = parse_definition(document() | {"fields": fields})
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(connection, [definition])

        metadata = await client.get(f"/api/metadata/objects/{oldest.object_key}")
        assert metadata.status_code == HTTPStatus.OK, metadata.text
        current = await client.post(
            records_path,
            headers=headers,
            json={
                "modelRevision": metadata.json()["modelRevision"],
                "values": {"name": "New"},
            },
        )
        assert current.status_code == HTTPStatus.CREATED, current.text
        newest_values = current.json()["values"]
        assert newest_values["sequence"] == "PRJ-000086-Test"
        assert UUID(newest_values["externalId"]).version == uuid_version

        async def values(record_id: UUID | str) -> dict[str, object]:
            result = await client.get(f"{records_path}/{record_id}")
            assert result.status_code == HTTPStatus.OK, result.text
            payload = result.json()["values"]
            assert isinstance(payload, dict)
            return cast("dict[str, object]", payload)

        assert (await values(oldest.id)).get("sequence") is None
        worker = await harness.container.get(WorkerHost)
        job_path = "/api/operations/jobs/generated-field-fills"
        for field in ("sequence", "externalId", "sequence"):
            body = {
                "objectKey": oldest.object_key,
                "fieldKey": field,
                "idempotencyKey": str(uuid4()),
            }
            response = await client.post(job_path, headers=headers, json=body)
            assert response.status_code == HTTPStatus.OK, response.text
            job_id = response.json()["job"]["id"]
            repeated = await client.post(job_path, headers=headers, json=body)
            assert repeated.json()["created"] is False
            assert repeated.json()["job"]["id"] == job_id
            while (result := await next_job(worker.once)).status == "queued":
                assert str(result.job_id) == job_id
            assert (result.status, str(result.job_id)) == ("succeeded", job_id)

        first_values = await values(oldest.id)
        second_values = await values(second.json()["id"])
        assert first_values["sequence"] == "PRJ-000084-Test"
        assert second_values["sequence"] == "PRJ-000085-Test"
        issued = [
            UUID(str(entry["externalId"]))
            for entry in (first_values, second_values, newest_values)
        ]
        assert len(set(issued)) == len(issued)
        assert {item.version for item in issued} == {uuid_version}
        assert await values(current.json()["id"]) == newest_values

    run_http_scenario(scenario)


def test_expression_rebuild_retains_only_numbers_in_both_templates() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, _ = await login_client(client)
        _, oldest = await setup(harness)
        headers = {"X-CSRF-Token": csrf}
        records = f"/api/records/{oldest.object_key}"
        applier = await harness.container.get(SchemaApplier)

        async def publish(prefix: str, digits: int | None) -> str:
            tags: list[dict[str, object]] = [
                {"id": "prefix", "kind": "text", "text": prefix}
            ]
            if digits is not None:
                tags.append({"id": "number", "kind": "number", "digits": digits})
            fields = cast("dict[str, object]", document()["fields"])
            fields["code"] = {
                "type": "expression",
                "config": {"start": 80, "tags": tags},
            }
            definition = parse_definition(document() | {"fields": fields})
            async with harness.database.engine.begin() as connection:
                await applier.apply_definitions(connection, [definition])
            metadata = await client.get(f"/api/metadata/objects/{oldest.object_key}")
            assert metadata.status_code == HTTPStatus.OK, metadata.text
            return str(metadata.json()["modelRevision"])

        async def read(record_id: UUID | str) -> tuple[object, int]:
            response = await client.get(f"{records}/{record_id}")
            assert response.status_code == HTTPStatus.OK, response.text
            row = response.json()
            return row["values"].get("code"), int(row["version"])

        worker = await harness.container.get(WorkerHost)

        async def rebuild() -> None:
            response = await client.post(
                "/api/operations/jobs/calculation-rebuilds",
                headers=headers,
                json={
                    "objectKey": oldest.object_key,
                    "fieldKey": "code",
                    "runAutomations": False,
                    "idempotencyKey": str(uuid4()),
                },
            )
            assert response.status_code == HTTPStatus.OK, response.text
            completed = await next_job(worker.once)
            assert str(completed.job_id) == response.json()["job"]["id"]
            assert completed.status == "succeeded", completed

        response = await client.post(
            records,
            headers=headers,
            json={"modelRevision": await publish("PRJ-", 4), "values": {"name": "New"}},
        )
        assert response.status_code == HTTPStatus.CREATED, response.text
        newest = str(response.json()["id"])
        assert response.json()["values"]["code"] == "PRJ-0081"
        assert (await read(oldest.id))[0] is None
        await rebuild()
        assert (await read(oldest.id))[0] == "PRJ-0080"

        await publish("X-", 2)
        assert (await read(newest))[0] == "PRJ-0081"
        await rebuild()
        value_and_version = await read(newest)
        assert value_and_version[0] == "X-81"
        await rebuild()
        assert await read(newest) == value_and_version

        await publish("no number", None)
        await rebuild()
        assert (await read(newest))[0] == "no number"
        await publish("again-", 3)
        await rebuild()
        issued = {(await read(oldest.id))[0], (await read(newest))[0]}
        assert issued == {"again-082", "again-083"}

    run_http_scenario(scenario)


def test_import_expressions_use_original_record_dates() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, _ = await login_client(client)
        _, oldest = await setup(harness)
        fields = cast("dict[str, object]", document()["fields"])
        fields["stamp"] = {
            "type": "expression",
            "config": {
                "tags": [
                    {"id": "date", "kind": "date"},
                    {"id": "separator", "kind": "text", "text": " | "},
                    {"id": "copied", "kind": "field", "path": "createdAt"},
                ]
            },
        }
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(
                connection, [parse_definition(document() | {"fields": fields})]
            )
        metadata = await client.get(f"/api/metadata/objects/{oldest.object_key}")
        records = f"/api/records/{oldest.object_key}"
        headers = {"X-CSRF-Token": csrf}
        response = await client.post(
            records + "/import",
            headers=headers,
            json={
                "modelRevision": metadata.json()["modelRevision"],
                "headers": ["Title", "Last updated"],
                "mapping": [
                    {"column": 0, "field": "name"},
                    {"column": 1, "field": "updatedAt"},
                ],
                "rows": [["Imported", "16.09.2020 13:36:55"]],
            },
        )
        assert response.status_code == HTTPStatus.OK, response.text
        rows = (await client.post(records + "/query", headers=headers, json={})).json()[
            "items"
        ]
        row = next(item for item in rows if item["values"]["name"] == "Imported")
        assert row["createdAt"].startswith("2020-09-16")
        assert row["values"]["stamp"] == f"16/09/2020 | {row['createdAt']}"

    run_http_scenario(scenario)


def test_operator_routes_require_current_admin_and_valid_csrf() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        assert (
            await client.get("/api/operations/audit")
        ).status_code == HTTPStatus.UNAUTHORIZED
        assert (
            await client.get("/api/operations/jobs")
        ).status_code == HTTPStatus.UNAUTHORIZED
        csrf, _ = await login_client(client)
        await create_test_user(client, csrf)
        _, item = await setup(harness)
        body = update_payload(item)
        for headers in (
            {},
            {"X-CSRF-Token": "bad"},
            {"X-CSRF-Token": csrf, "Origin": "https://evil.example"},
        ):
            response = await client.post(
                "/api/operations/jobs/record-updates", json=body, headers=headers
            )
            assert response.status_code == HTTPStatus.FORBIDDEN
        member_csrf, _ = await login_client(client, "member@example.com")
        assert (
            await client.get("/api/operations/audit")
        ).status_code == HTTPStatus.FORBIDDEN
        assert (
            await client.get("/api/operations/jobs")
        ).status_code == HTTPStatus.FORBIDDEN
        denied = await client.post(
            "/api/operations/jobs/record-updates",
            json=body,
            headers={"X-CSRF-Token": member_csrf},
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN
        async with harness.database.engine.connect() as connection:
            assert await connection.scalar(select(func.count()).select_from(jobs)) == 0

    run_http_scenario(scenario)


def test_http_job_round_trip_idempotency_safe_status_and_attempt_journal() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, _ = await login_client(client)
        _, item = await setup(harness)
        body = update_payload(item, "PRIVATE-NEW-VALUE") | {
            "idempotencyKey": "http-retry"
        }
        headers = {"X-CSRF-Token": csrf}
        first = await client.post(
            "/api/operations/jobs/record-updates", headers=headers, json=body
        )
        assert first.status_code == HTTPStatus.OK, first.text
        second = await client.post(
            "/api/operations/jobs/record-updates", headers=headers, json=body
        )
        assert second.status_code == HTTPStatus.OK, second.text
        assert first.json()["created"] is True
        assert second.json()["created"] is False
        job_id = first.json()["job"]["id"]
        assert second.json()["job"]["id"] == job_id
        assert "PRIVATE-NEW-VALUE" not in first.text
        assert first.headers["cache-control"] == "no-store"
        changed = await client.post(
            "/api/operations/jobs/record-updates",
            headers=headers,
            json=body | {"values": {"name": "DIFFERENT"}},
        )
        assert changed.status_code == HTTPStatus.CONFLICT
        assert (
            await next_job((await harness.container.get(WorkerHost)).once)
        ).status == "succeeded"
        status = await client.get(f"/api/operations/jobs/{job_id}")
        assert status.status_code == HTTPStatus.OK
        assert status.json()["status"] == "succeeded"
        attempt_result = await client.get(f"/api/operations/jobs/{job_id}/attempts")
        assert attempt_result.status_code == HTTPStatus.OK
        assert [row["outcome"] for row in attempt_result.json()["items"]] == [
            "succeeded"
        ]
        assert "leaseToken" not in attempt_result.text

    run_http_scenario(scenario)


def test_client_cannot_choose_principal_handler_or_suppression() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, _ = await login_client(client)
        _, item = await setup(harness)
        for injection in (
            {"actorId": str(item.id)},
            {"isSystemAdministrator": True},
            {"handler": "os.system"},
            {"suppressAutomation": True},
            {"context": {"effectiveUserId": str(item.id)}},
        ):
            result = await client.post(
                "/api/operations/jobs/record-updates",
                headers={"X-CSRF-Token": csrf},
                json=update_payload(item) | injection,
            )
            assert result.status_code == HTTPStatus.UNPROCESSABLE_CONTENT
            assert "os.system" not in result.text
        async with harness.database.engine.connect() as connection:
            assert await connection.scalar(select(func.count()).select_from(jobs)) == 0

    run_http_scenario(scenario)


def test_audit_uses_generated_trace_not_client_claim_and_is_not_cached() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, admin = await login_client(client)
        _, item = await setup(harness)
        result = await client.patch(
            f"/api/records/{item.object_key}/{item.id}",
            headers={
                "X-CSRF-Token": csrf,
                "X-Request-ID": "forged-correlation",
                "X-Actor-ID": str(item.id),
            },
            json={
                "expectedVersion": item.version,
                "modelRevision": item.model_revision,
                "values": {"name": "From API"},
            },
        )
        assert result.status_code == HTTPStatus.OK, result.text
        trace = result.headers["x-request-id"]
        UUID(trace)
        assert trace != "forged-correlation"
        response = await client.get(
            "/api/operations/audit", params={"record_id": str(item.id)}
        )
        assert response.status_code == HTTPStatus.OK
        assert response.headers["cache-control"] == "no-store"
        latest = response.json()["items"][-1]
        assert latest["context"]["correlationId"] == trace
        assert latest["context"]["actorUserId"] == admin.id
        assert latest["details"]["after"]["values"]["name"] == "From API"

    run_http_scenario(scenario)


def test_job_cancellation_has_version_check_and_never_runs_cancelled_job() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, _ = await login_client(client)
        _, item = await setup(harness)
        result = await client.post(
            "/api/operations/jobs/record-updates",
            headers={"X-CSRF-Token": csrf},
            json=update_payload(item),
        )
        assert result.status_code == HTTPStatus.OK, result.text
        job = result.json()["job"]
        path = f"/api/operations/jobs/{job['id']}/cancel"
        stale = await client.post(
            path,
            headers={"X-CSRF-Token": csrf},
            json={"expectedVersion": job["version"] + 1},
        )
        assert stale.status_code == HTTPStatus.CONFLICT
        cancelled = await client.post(
            path,
            headers={"X-CSRF-Token": csrf},
            json={"expectedVersion": job["version"]},
        )
        assert cancelled.status_code == HTTPStatus.OK
        assert cancelled.json()["status"] == "cancelled"
        assert (await (await harness.container.get(WorkerHost)).once()).status == "idle"

    run_http_scenario(scenario)


def test_worker_rehydrates_current_roles_after_enqueue_not_stale_grant() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(
            harness, case, permit_test_user("read"), permit_test_user("update")
        )
        await assign_test_role(harness, case)
        created = await client.post(
            f"/api/records/{BUSINESS}",
            headers=case.admin_headers,
            json={
                "modelRevision": case.model_revision,
                "values": {"name": "Initial"},
            },
        )
        assert created.status_code == HTTPStatus.CREATED, created.text
        job_request = JobRequest(
            HandlerKey("records.update", 1),
            {
                "objectKey": BUSINESS,
                "recordId": created.json()["id"],
                "expectedVersion": created.json()["version"],
                "modelRevision": created.json()["modelRevision"],
                "values": {"name": "Revoked edit"},
            },
            context(case.member_id),
        )
        queued = await (await harness.container.get(DurableJobs)).enqueue(job_request)
        await assign_test_role(harness, case, enabled=False)
        assert (
            await next_job((await harness.container.get(WorkerHost)).once)
        ).status == "failed"
        status = await client.get(f"/api/operations/jobs/{queued.job.id}")
        assert status.json()["failureCode"] == "access_denied"
        current = await client.get(f"/api/records/{BUSINESS}/{created.json()['id']}")
        assert current.json()["values"]["name"] == "Initial"

    run_http_scenario(scenario)


def test_worker_cli_once_uses_the_installed_package_and_closes_its_resources() -> None:
    async def scenario(_client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        queued = await (await harness.container.get(DurableJobs)).enqueue(
            request(admin, item)
        )
        environment = {
            key: value
            for key, value in os.environ.items()
            if not key.startswith("MP_CRM_")
        }
        environment["MP_CRM_ENV"] = "test"
        environment["MP_CRM_DATABASE_URL"] = (
            harness.settings.database_url.get_secret_value()
        )

        def execute() -> subprocess.CompletedProcess[str]:
            return subprocess.run(
                [sys.executable, "-m", "mp_crm.bootstrap.worker_cli", "--once"],
                env=environment,
                capture_output=True,
                text=True,
                timeout=25,
                check=False,
            )

        result = await asyncio.to_thread(execute)
        assert result.returncode == 0, "Worker process failed; inspect sanitized output"
        assert json.loads(result.stdout) == {
            "jobId": str(queued.job.id),
            "status": "succeeded",
        }
        assert environment["MP_CRM_DATABASE_URL"] not in result.stdout + result.stderr

    run_http_scenario(scenario)


def test_relation_change_is_journaled_once_and_noop_preserves_history() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        source = await create_test_record(client, case)
        target = await create_test_record(client, case, key="RelationTag")
        changed = await change_test_record(
            client, case, "tags", source, RelationTestMutation(target)
        )
        assert changed.status_code == HTTPStatus.OK, changed.text
        history_before = await client.get(
            "/api/operations/audit", params={"record_id": source["id"]}
        )
        assert history_before.status_code == HTTPStatus.OK
        links = [
            item
            for item in history_before.json()["items"]
            if item["type"] == "relation.link"
        ]
        assert (
            len(links) == EXPECTED_LINK_EVENTS
        )  # owner initialization plus the explicit tag edge
        current = await client.get(f"/api/records/{source['objectKey']}/{source['id']}")
        assert current.status_code == HTTPStatus.OK
        # Explicit record GET now journals a read occurrence. Compare the no-op
        # against the history after that read, retaining an exact equality check.
        history_before = await client.get(
            "/api/operations/audit", params={"record_id": source["id"]}
        )
        repeated = await change_test_record(
            client, case, "tags", current.json(), RelationTestMutation(target)
        )
        assert repeated.status_code == HTTPStatus.OK, repeated.text
        history_after = await client.get(
            "/api/operations/audit", params={"record_id": source["id"]}
        )
        assert history_after.json() == history_before.json()

    run_http_scenario(scenario)
