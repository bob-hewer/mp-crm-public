"""Unsaved shared sources participate in the existing view-mapping preview."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest

from tests.test_access_postgres import setup_access_scenario
from tests.test_auth_postgres import run_http_scenario

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_view_fields_resolves_draft_catalogs_without_publishing_them() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        identity = str(uuid4())
        source = {
            "formatVersion": 2,
            "key": "CatalogPreview",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text"},
                "color": {
                    "type": "enum",
                    "config": {
                        "optionSource": {"kind": "catalog", "catalogId": identity}
                    },
                },
            },
        }
        catalog = {
            "id": identity,
            "key": "preview_colors",
            "label": "Colors",
            "active": True,
            "items": [{"id": str(uuid4()), "key": "blue", "label": "Blue", "order": 0}],
        }
        endpoint = "/api/admin/configuration/editor/view-fields"
        exported = (await client.get("/api/admin/configuration/export")).json()
        body = {"entity": source, "catalogs": [catalog]}
        response = await client.post(endpoint, headers=case.admin_headers, json=body)
        assert response.status_code == HTTPStatus.OK, response.text
        assert response.json()["kanban"]["statusField"] == ["color"]
        assert response.json()["calendar"]["colorField"] == ["color"]
        assert (
            await client.post(endpoint, headers=case.member_headers, json=body)
        ).status_code == HTTPStatus.FORBIDDEN
        missing = await client.post(
            endpoint, headers=case.admin_headers, json={"entity": source}
        )
        assert missing.status_code == HTTPStatus.UNPROCESSABLE_CONTENT, missing.text
        after = (await client.get("/api/admin/configuration/export")).json()
        assert after == exported

    run_http_scenario(scenario)
