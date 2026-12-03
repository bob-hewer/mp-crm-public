"""Bounded previews preserve the existing relation endpoint and target ACL."""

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
from tests.test_calculations_metadata import relation_documents
from tests.test_calculations_postgres import apply_test_definitions, set_test_project

if TYPE_CHECKING:
    import httpx

    from mp_crm.records.models import RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_relation_previews_are_bounded_bidirectional_and_authorized() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await apply_test_definitions(harness, relation_documents())
        writer = await harness.container.get(RecordWriter)
        project = await writer.create("CalcProject", {"name": "Populated"})
        empty = await writer.create("CalcProject", {"name": "Empty"})
        items: list[RecordResult] = []
        for index in range(7):
            item = await writer.create(
                "CalcItem",
                {"name": f"Item {index}", "amount": "1.00", "status": "paid"},
            )
            await set_test_project(harness, case.admin_id, item, project)
            items.append(item)
        url = "/api/relations/CalcItem/project/previews"
        payload = {
            "anchors": [
                {"objectKey": "CalcProject", "recordId": str(row.id)}
                for row in [project, empty]
            ],
            "direction": "reverse",
            "relatedObject": "CalcItem",
        }
        response = await client.post(url, headers=case.admin_headers, json=payload)
        assert response.status_code == HTTPStatus.OK, response.text
        pages = response.json()
        assert len(pages[str(project.id)]["items"]) == len(items)
        assert pages[str(project.id)]["total"] == len(items)
        assert pages[str(empty.id)]["items"] == []
        assert pages[str(empty.id)]["total"] == 0
        forward = await client.post(
            url,
            headers=case.admin_headers,
            json={
                "anchors": [
                    {"objectKey": "CalcItem", "recordId": str(item.id)}
                    for item in items
                ],
                "relatedObject": "CalcProject",
                "direction": "forward",
            },
        )
        assert forward.status_code == HTTPStatus.OK, forward.text
        assert all(
            page["items"][0]["id"] == str(project.id)
            for page in forward.json().values()
        )
        await permission_rules(
            harness,
            case,
            Permission("CalcProject", "read", "all"),
            Permission("CalcItem", "read", "all"),
            Permission("CalcItem", "read", "denied", "amount"),
        )
        await assign_test_role(harness, case)
        visible = await client.post(url, headers=case.member_headers, json=payload)
        assert visible.status_code == HTTPStatus.OK, visible.text
        assert all(
            "amount" not in row["values"]
            for row in visible.json()[str(project.id)]["items"]
        )
        await permission_rules(
            harness,
            case,
            Permission("CalcProject", "read", "all"),
            Permission("CalcItem", "read", "denied"),
        )
        restricted = await client.post(url, headers=case.member_headers, json=payload)
        assert restricted.status_code == HTTPStatus.OK, restricted.text
        page = restricted.json()[str(project.id)]
        assert page["total"] == len(items)
        assert {row["id"] for row in page["items"]} == {str(item.id) for item in items}
        assert {row["referenceLabel"] for row in page["items"]} == {
            f"Item {index}" for index in range(len(items))
        }
        assert all(
            row["referenceReadable"] is False
            and row["values"] == {}
            and row["createdBy"] is None
            and row["updatedBy"] is None
            for row in page["items"]
        )
        assert (
            await client.get(
                f"/api/records/CalcItem/{items[0].id}", headers=case.member_headers
            )
        ).status_code == HTTPStatus.FORBIDDEN
        await permission_rules(
            harness,
            case,
            Permission("CalcProject", "read", "denied"),
            Permission("CalcItem", "read", "all"),
        )
        denied_anchor = await client.post(
            url, headers=case.member_headers, json=payload
        )
        assert denied_anchor.status_code == HTTPStatus.FORBIDDEN
        oversized = await client.post(
            url,
            headers=case.admin_headers,
            json={**payload, "anchors": payload["anchors"] * 26},
        )
        assert oversized.status_code == HTTPStatus.UNPROCESSABLE_ENTITY

    run_http_scenario(scenario)
