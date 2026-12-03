"""Unsupported authorized reference objects have an empty action catalogue."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING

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


def test_unsupported_catalogue_preserves_real_read_denials() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        url = "/api/workflow-actions?object_key=User&surface=record"
        anonymous = await client.get(url)
        assert anonymous.status_code == HTTPStatus.UNAUTHORIZED
        assert anonymous.json()["error"]["code"] == "AUTHENTICATION_REQUIRED"
        case = await setup_access_scenario(client, harness)
        admin = await client.get(url, headers=case.admin_headers)
        assert admin.status_code == HTTPStatus.OK, admin.text
        assert admin.json() == {"items": []}
        assert (
            await client.get(url, headers=case.member_headers)
        ).status_code == HTTPStatus.FORBIDDEN
        await permission_rules(harness, case, Permission("$admin.users", "read", "all"))
        await assign_test_role(harness, case)
        allowed = await client.get(url, headers=case.member_headers)
        assert allowed.status_code == HTTPStatus.OK, allowed.text
        assert allowed.json() == {"items": []}
        physical = await client.get(
            f"/api/workflow-actions?object_key={BUSINESS}&surface=record",
            headers=case.member_headers,
        )
        assert physical.status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)
