from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING

import pytest

from tests.presentation_support import ENTITY, create, grant, setup
from tests.test_auth_postgres import run_http_scenario

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_export_scopes_projection_and_field_permissions() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        first = await create(harness, case.admin_id, "Первая")
        second = await create(harness, case.admin_id, "Вторая")
        await grant(harness, case, denied=("secret",))
        url = f"/api/records/{ENTITY}/export"
        fields = ["name", "owner", "owner.displayName", "createdAt"]
        all_rows = await client.post(
            url, headers=case.admin_headers, json={"fields": fields}
        )
        assert all_rows.status_code == HTTPStatus.OK, all_rows.text
        rows = all_rows.json()["rows"]
        assert [row[0] for row in rows] == ["Первая", "Вторая"]
        assert rows[0][1] == rows[0][2]
        assert rows[0][2]
        assert rows[0][3]
        selected = await client.post(
            url,
            headers=case.admin_headers,
            json={
                "fields": ["name"],
                "recordIds": [str(second.id), str(first.id)],
            },
        )
        assert selected.status_code == HTTPStatus.OK, selected.text
        assert selected.json()["rows"] == [["Вторая"], ["Первая"]]
        filtered = await client.post(
            url,
            headers=case.admin_headers,
            json={
                "fields": ["name"],
                "query": {"search": "Вторая"},
            },
        )
        assert filtered.json()["rows"] == [["Вторая"]]
        for direction, expected in (
            ("asc", [["Вторая"], ["Первая"]]),
            ("desc", [["Первая"], ["Вторая"]]),
        ):
            result = await client.post(
                url,
                headers=case.admin_headers,
                json={
                    "fields": ["name"],
                    "query": {"sortField": "name", "sortDirection": direction},
                },
            )
            assert result.status_code == HTTPStatus.OK, result.text
            assert result.json()["rows"] == expected
        hidden = await client.post(
            url, headers=case.member_headers, json={"fields": ["secret"]}
        )
        assert hidden.status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)
