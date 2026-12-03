"""Collaborative edit snapshots respect current row/field/dependency access."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING

import pytest

from mp_crm.core.access.models import Permission
from mp_crm.records.writer import RecordWriter
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_calculations_metadata import relation_documents, scalar_document
from tests.test_calculations_postgres import apply_test_definitions, set_test_project
from tests.test_record_preview_http import execution_counts

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_field_attribution_is_version_fenced_and_never_exposes_hidden_values() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await apply_test_definitions(
            harness,
            [scalar_document({"enabled": True, "expression": "quantity * price"})],
        )
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(
            "CalcScalar", {"name": "A", "quantity": 3, "price": "0.10"}
        )
        url = f"/api/records/CalcScalar/{row.id}"
        initial = (await client.get(url, headers=case.admin_headers)).json()
        changed = await client.patch(
            url,
            headers=case.admin_headers,
            json={
                "expectedVersion": initial["version"],
                "modelRevision": initial["modelRevision"],
                "values": {"quantity": 7},
            },
        )
        assert changed.status_code == HTTPStatus.OK, changed.text
        before = await execution_counts(harness)
        feed = await client.get(
            url + "/changes",
            headers=case.admin_headers,
            params={"since_version": initial["version"]},
        )
        assert feed.status_code == HTTPStatus.OK, feed.text
        body = feed.json()
        assert body["record"]["version"] == changed.json()["version"]
        assert (
            body["record"]["values"]["quantity"] == changed.json()["values"]["quantity"]
        )
        stamp = next(item for item in body["fields"] if item["field"] == "quantity")
        assert stamp["actorId"] == str(case.admin_id)
        assert stamp["at"]
        assert "before" not in stamp
        assert "after" not in stamp
        unchanged = await client.get(
            url + "/changes",
            headers=case.admin_headers,
            params={"since_version": body["record"]["version"]},
        )
        assert unchanged.json()["fields"] == []
        assert await execution_counts(harness) == before
        await permission_rules(
            harness,
            case,
            Permission("CalcScalar", "read", "all"),
            Permission("CalcScalar", "read", "denied", "quantity"),
        )
        await assign_test_role(harness, case)
        hidden = await client.get(
            url + "/changes",
            headers=case.member_headers,
            params={"since_version": initial["version"]},
        )
        assert hidden.status_code == HTTPStatus.OK, hidden.text
        assert "quantity" not in hidden.json()["record"]["values"]
        assert hidden.json()["record"]["values"]["total"] == "0.70"
        assert "quantity" not in {item["field"] for item in hidden.json()["fields"]}
        await permission_rules(
            harness, case, Permission("CalcScalar", "read", "denied")
        )
        denied = await client.get(
            url + "/changes",
            headers=case.member_headers,
            params={"since_version": initial["version"]},
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)


def test_relation_snapshots_and_inverse_attribution_use_authorized_queries() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await apply_test_definitions(harness, relation_documents())
        writer = await harness.container.get(RecordWriter)
        project = await writer.create("CalcProject", {"name": "P"})
        item = await writer.create(
            "CalcItem", {"name": "I", "amount": "0.10", "status": "paid"}
        )
        await set_test_project(harness, case.admin_id, item, project)
        item_feed = await client.get(
            f"/api/records/CalcItem/{item.id}/changes",
            headers=case.admin_headers,
            params={"since_version": item.version},
        )
        assert item_feed.status_code == HTTPStatus.OK, item_feed.text
        assert item_feed.json()["record"]["values"]["project"] == str(project.id)
        assert "project" in {change["field"] for change in item_feed.json()["fields"]}
        project_feed = await client.get(
            f"/api/records/CalcProject/{project.id}/changes",
            headers=case.admin_headers,
            params={"since_version": project.version},
        )
        assert project_feed.status_code == HTTPStatus.OK, project_feed.text
        assert project_feed.json()["record"]["values"]["items"] == [str(item.id)]
        assert "items" in {change["field"] for change in project_feed.json()["fields"]}

    run_http_scenario(scenario)
