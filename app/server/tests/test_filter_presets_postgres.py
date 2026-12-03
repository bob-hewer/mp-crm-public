"""Named shared conditions, personal favorites and independent recipient copies."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest

from mp_crm.core.access.models import Permission
from tests.test_access_postgres import (
    BUSINESS,
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_filter_presets_follow_current_roles_and_copy_conditions() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(harness, case, Permission(BUSINESS, "read", "all"))
        await assign_test_role(harness, case)
        base = f"/api/filters/{BUSINESS}/presets"
        source = str(uuid4())
        recipient = str(uuid4())
        url = f"{base}/{source}"
        admin = case.admin_headers
        member = case.member_headers
        body = {
            "name": "Demo",
            "filters": [{"field": "name", "op": "contains", "value": "demo"}],
            "expectedVersion": 0,
            "shared": True,
            "incremental": False,
        }
        saved = await client.put(url, headers=admin, json=body)
        assert saved.is_success, saved.text
        visible = await client.get(base, headers=member)
        assert visible.is_success, visible.text
        assert visible.json()["items"][0]["editable"] is False
        assert not visible.json()["canManageShared"]
        body.update(name="Demo 2", expectedVersion=1)
        denied = await client.put(url, headers=member, json=body)
        assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text
        starred = await client.put(
            url + "/favorite", headers=member, json={"favorite": True}
        )
        assert starred.is_success, starred.text
        assert not (await client.get(base, headers=admin)).json()["items"][0][
            "favorite"
        ]
        copied = await client.post(
            url + "/copy",
            headers=admin,
            json={"id": recipient, "recipientId": str(case.member_id)},
        )
        assert copied.is_success, copied.text
        body["filters"] = [{"field": "secret", "op": "eq", "value": "closed"}]
        changed = await client.put(url, headers=admin, json=body)
        assert changed.is_success, changed.text
        stale = await client.put(url, headers=admin, json=body)
        assert stale.status_code == HTTPStatus.CONFLICT, stale.text
        await permission_rules(
            harness,
            case,
            Permission(BUSINESS, "read", "all"),
            Permission(BUSINESS, "read", "denied", "secret"),
        )
        rows = (await client.get(base, headers=member)).json()["items"]
        assert [p["id"] for p in rows] == [recipient]
        assert rows[0]["filters"] == [
            {"field": "name", "op": "contains", "value": "demo"}
        ]
        assert rows[0]["editable"]
        assert not rows[0]["shared"]
        assert [
            p["id"] for p in (await client.get(base, headers=admin)).json()["items"]
        ] == [source]
        deleted = await client.delete(url + "?expectedVersion=2", headers=admin)
        assert deleted.is_success, deleted.text
        assert (await client.get(base, headers=member)).json()["items"] == rows

    run_http_scenario(scenario)
