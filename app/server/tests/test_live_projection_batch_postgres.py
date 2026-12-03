"""Fresh PostgreSQL auth and ACL survive batching and its isolated fallback."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING
from unittest.mock import patch
from uuid import uuid4

import pytest

from mp_crm.api.field_editing_live import FieldEditingLive, compact_field_records
from mp_crm.api.live_routes import project_update
from mp_crm.core.access.field_editing import FieldEditing
from mp_crm.core.access.live_records import AuthorizedLiveRecords
from mp_crm.core.access.models import Permission
from mp_crm.core.auth.errors import AuthenticationRequiredError
from mp_crm.core.auth.session_access import SessionAccess
from mp_crm.core.auth.session_lifecycle import SessionLifecycle
from mp_crm.records.writer import RecordWriter
from tests.test_access_postgres import (
    BUSINESS,
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import COOKIE, run_http_scenario
from tests.value_assertions import object_items

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_one_fresh_auth_for_many_records_and_revoke_fails_closed() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(harness, case, Permission(BUSINESS, "read", "all"))
        await assign_test_role(harness, case)
        writer = await harness.container.get(RecordWriter)
        rows = [await writer.create(BUSINESS, {"name": str(i)}) for i in range(3)]
        token = case.member_headers["Cookie"].removeprefix(f"{COOKIE}=")
        sessions = await harness.container.get(SessionAccess)
        records = await harness.container.get(AuthorizedLiveRecords)
        fields = FieldEditingLive(
            await harness.container.get(FieldEditing), sessions, token
        )
        for row in rows:
            result = await fields.receive(
                json.dumps(
                    {
                        "type": "field.watch",
                        "requestId": str(uuid4()),
                        "address": {
                            "objectKey": BUSINESS,
                            "recordId": str(row.id),
                            "fieldKey": "name",
                        },
                    }
                )
            )
            assert "error" not in result
        update: dict[str, object] = {
            "type": "records.changed",
            "records": {BUSINESS: [str(row.id) for row in rows]},
            "relations": {},
        }
        with patch.object(
            sessions, "execute_actor", wraps=sessions.execute_actor
        ) as auth:
            result = compact_field_records(
                await project_update(sessions, token, fields, records, update)
            )
            assert auth.call_count == 1
        assert len(object_items(result["fields"])) == len(rows)
        assert len(object_items(result["fieldRecords"])) == len(rows)
        # One deleted watched row rejects the batch, but the healthy siblings
        # still arrive through independent transactions after that rollback.
        await writer.archive(BUSINESS, rows[0].id, rows[0].version)
        result = compact_field_records(
            await project_update(sessions, token, fields, records, update)
        )
        snapshots = object_items(result["fields"])
        assert sum(item.get("unavailable") is True for item in snapshots) == 1
        await assign_test_role(harness, case, enabled=False)
        result = compact_field_records(
            await project_update(sessions, token, fields, records, update)
        )
        assert result["records"] == {}
        assert result["fieldRecords"] == []
        assert all(item.get("unavailable") for item in object_items(result["fields"]))
        lifecycle = await harness.container.get(SessionLifecycle)
        await lifecycle.logout(token, case.member_headers["X-CSRF-Token"])
        with pytest.raises(AuthenticationRequiredError):
            await project_update(sessions, token, fields, records, update)

    run_http_scenario(scenario)
