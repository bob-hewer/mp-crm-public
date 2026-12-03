"""PostgreSQL acceptance for audit reads, calculated values, ACL and feed settings."""

from __future__ import annotations

from copy import deepcopy
from http import HTTPStatus
from typing import TYPE_CHECKING, cast

import pytest

from mp_crm.core.access.models import Permission
from mp_crm.records.field_catalogue import ENVELOPE_KEYS, envelope_field_sources
from mp_crm.records.writer import RecordWriter
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_audit_field_capabilities import source
from tests.test_auth_postgres import run_http_scenario
from tests.test_calculations_postgres import apply_test_definitions

if TYPE_CHECKING:
    from pathlib import Path

    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
CONFIGURATION = "/api/admin/configuration"


def test_audit_api_queries_calculations_aggregation_and_field_permissions() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        document = source()
        cast("dict[str, object]", document["fields"]).update(
            {
                "createdCopy": {
                    "type": "datetime",
                    "formula": {"enabled": True, "expression": "createdAt"},
                },
                "updatedCopy": {
                    "type": "datetime",
                    "formula": {"enabled": True, "expression": "updatedAt"},
                },
            }
        )
        await apply_test_definitions(harness, [document])
        writer = await harness.container.get(RecordWriter)
        first = await writer.create(
            "AuditExample", {"name": "First"}, actor_id=case.admin_id
        )
        second = await writer.create(
            "AuditExample", {"name": "Second"}, actor_id=case.admin_id
        )
        changed = await writer.update(
            "AuditExample",
            first.id,
            first.version,
            {"name": "Changed"},
            actor_id=case.admin_id,
        )
        assert changed.values["createdCopy"] == changed.created_at
        assert changed.values["updatedCopy"] == changed.updated_at
        query = await client.post(
            "/api/records/AuditExample/query",
            headers=case.admin_headers,
            json={
                "sortField": "createdAt",
                "sortDirection": "asc",
                "filters": [
                    {
                        "field": "createdBy",
                        "op": "eq",
                        "value": {"$context": "current_user"},
                    },
                    {
                        "field": "createdAt",
                        "op": "gte",
                        "value": first.created_at.isoformat(),
                    },
                ],
            },
        )
        assert query.status_code == HTTPStatus.OK, query.text
        items = query.json()["items"]
        assert [item["id"] for item in items] == [str(first.id), str(second.id)]
        assert items[0]["values"]["updatedCopy"] == items[0]["updatedAt"]
        aggregated = await client.post(
            "/api/analytics/AuditExample/aggregate",
            headers=case.admin_headers,
            json={
                "aggregate": "max",
                "field": "updatedAt",
                "groupBy": "createdBy",
            },
        )
        assert aggregated.status_code == HTTPStatus.OK, aggregated.text
        assert aggregated.json()["items"][0]["group"] == str(case.admin_id)
        assert aggregated.json()["items"][0]["value"] == items[0]["updatedAt"]
        current = await client.get(
            f"/api/records/AuditExample/{first.id}", headers=case.admin_headers
        )
        assert current.status_code == HTTPStatus.OK, current.text
        for key in ENVELOPE_KEYS:
            rejected = await client.patch(
                f"/api/records/AuditExample/{first.id}",
                headers=case.admin_headers,
                json={
                    "expectedVersion": current.json()["version"],
                    "modelRevision": current.json()["modelRevision"],
                    "values": {key: current.json()[key]},
                },
            )
            assert rejected.status_code == HTTPStatus.FORBIDDEN, rejected.text
        await permission_rules(
            harness,
            case,
            Permission("AuditExample", "read", "all"),
            Permission("AuditExample", "read", "denied", "createdBy"),
            Permission("AuditExample", "read", "denied", "updatedAt"),
        )
        await assign_test_role(harness, case)
        visible = await client.get(
            f"/api/records/AuditExample/{first.id}", headers=case.member_headers
        )
        assert visible.status_code == HTTPStatus.OK, visible.text
        assert "createdBy" not in visible.json()
        assert "updatedAt" not in visible.json()
        hidden_query = await client.post(
            "/api/records/AuditExample/query",
            headers=case.member_headers,
            json={
                "filters": [
                    {"field": "createdBy", "op": "eq", "value": str(case.admin_id)}
                ],
            },
        )
        assert hidden_query.status_code == HTTPStatus.FORBIDDEN, hidden_query.text

    run_http_scenario(scenario)


async def publish_settings(
    client: httpx.AsyncClient, bundle: dict[str, object], headers: dict[str, str]
) -> None:
    plan = await client.post(
        CONFIGURATION + "/plan", headers=headers, json={"bundle": bundle}
    )
    assert plan.status_code == HTTPStatus.OK, plan.text
    result = await client.post(
        CONFIGURATION + "/publish",
        headers=headers,
        json={
            "bundle": bundle,
            "expectedRevision": plan.json()["baseRevision"],
            "expectedSourceDigest": plan.json()["sourceDigest"],
        },
    )
    assert result.status_code == HTTPStatus.OK, result.text


def test_factory_feed_settings_publish_and_capture_system_envelope(
    tmp_path: Path,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path
        case = await setup_access_scenario(client, harness)
        exported = await client.get(
            CONFIGURATION + "/export", headers=case.admin_headers
        )
        assert exported.status_code == HTTPStatus.OK, exported.text
        bundle = cast("dict[str, object]", exported.json()["bundle"])
        task = next(
            item
            for item in cast("list[dict[str, object]]", bundle["entities"])
            if item["key"] == "Task"
        )
        task["feedEnabled"] = True
        fields = cast("dict[str, dict[str, object]]", task["fields"])
        fields["priority"]["showInFeed"] = True
        fields["createdAt"] = {
            **envelope_field_sources()["createdAt"],
            "showInFeed": True,
        }
        await publish_settings(client, bundle, case.admin_headers)
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(
            "Task",
            {"name": "Audited task", "priority": "normal"},
            actor_id=case.admin_id,
        )
        feed = await client.get(
            f"/api/collaboration/Task/{row.id}/feed", headers=case.admin_headers
        )
        assert feed.status_code == HTTPStatus.OK, feed.text
        assert set(feed.json()["items"][0]["changes"]) >= {"createdAt", "priority"}
        roundtrip = await client.get(
            CONFIGURATION + "/export", headers=case.admin_headers
        )
        current = roundtrip.json()["bundle"]
        saved_task = next(item for item in current["entities"] if item["key"] == "Task")
        assert saved_task["feedEnabled"] is True
        assert saved_task["fields"]["createdAt"]["showInFeed"] is True
        rejected_bundle = deepcopy(current)
        protected = next(
            item for item in rejected_bundle["entities"] if item["key"] == "Task"
        )
        protected["fields"]["completed"]["required"] = False
        rejected = await client.post(
            CONFIGURATION + "/plan",
            headers=case.admin_headers,
            json={"bundle": rejected_bundle},
        )
        assert rejected.status_code == HTTPStatus.UNPROCESSABLE_CONTENT, rejected.text
        assert "completed" in rejected.text
        assert "required" in rejected.text
        saved_task["fields"]["createdAt"]["showInFeed"] = False
        await publish_settings(client, current, case.admin_headers)
        another = await writer.create(
            "Task", {"name": "Opted out", "priority": "normal"}, actor_id=case.admin_id
        )
        next_feed = await client.get(
            f"/api/collaboration/Task/{another.id}/feed", headers=case.admin_headers
        )
        assert next_feed.status_code == HTTPStatus.OK, next_feed.text
        assert all(
            "createdAt" not in item["changes"] for item in next_feed.json()["items"]
        )

    run_http_scenario(scenario)
