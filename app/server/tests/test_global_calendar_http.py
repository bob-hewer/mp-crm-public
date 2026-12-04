"""Global calendar mappings reuse the authorized interval and record writer owners."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING, cast

import pytest

from tests.execution_support import history
from tests.presentation_support import ENTITY, apply, create, document, grant, setup
from tests.test_auth_postgres import run_http_scenario

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
ROOT = f"/api/views/{ENTITY}/calendar"
MAPPING = {"enabled": True, "startField": "start", "endField": "end"}
RANGE = {
    "start": "2026-10-01T00:00:00Z",
    "endExclusive": "2026-11-01T00:00:00Z",
    "timeZone": "UTC",
    "mapping": MAPPING,
}


def test_calendar_display_demand_preserves_field_acl_and_changes_projection() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        private_value = "private"
        row = await create(
            harness,
            case.admin_id,
            "Demand",
            amount="100.00",
            start="2026-10-15T09:00:00Z",
            end="2026-10-15T10:00:00Z",
            secret=private_value,
        )
        await grant(harness, case, scope="all", denied=("secret",))
        plain = await client.post(
            ROOT + "/query", headers=case.member_headers, json=RANGE
        )
        assert plain.status_code == HTTPStatus.OK, plain.text
        assert "amount" not in plain.json()["events"][0]["values"]
        response = await client.post(
            ROOT + "/query",
            headers=case.member_headers,
            json=RANGE | {"fields": ["amount", "secret"]},
        )
        assert response.status_code == HTTPStatus.OK, response.text
        event = response.json()["events"][0]
        assert event["recordId"] == str(row.id)
        assert event["values"]["amount"] == "100.00"
        assert "secret" not in event["values"]
        await grant(harness, case, scope="all", denied=("amount", "secret"))
        revoked = await client.post(
            ROOT + "/query",
            headers=case.member_headers,
            json=RANGE | {"fields": ["amount", "secret"]},
        )
        assert revoked.status_code == HTTPStatus.OK, revoked.text
        assert "amount" not in revoked.json()["events"][0]["values"]
        assert revoked.json()["policyRevision"] != response.json()["policyRevision"]

    run_http_scenario(scenario)


async def disabled_calendar(harness: IdentityHarness) -> None:
    source = document()
    ui = cast("dict[str, object]", source["ui"])
    views = cast("dict[str, object]", ui["recordViews"])
    views["calendar"] = {"enabled": False}
    await apply(harness, source)


def test_private_mapping_keeps_row_acl_filters_and_visible_interval() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        await disabled_calendar(harness)
        await grant(harness, case, scope="own", write=True)
        values = {"start": "2026-10-15T09:00:00Z", "end": "2026-10-15T10:00:00Z"}
        mine = await create(harness, case.member_id, "Mine", **values)
        await create(harness, case.admin_id, "Other owner", **values)
        await create(harness, case.member_id, "Other status", status="done", **values)
        await create(
            harness,
            case.member_id,
            "Outside",
            start="2026-12-01T09:00:00Z",
            end="2026-12-01T10:00:00Z",
        )
        response = await client.post(
            ROOT + "/query",
            headers=case.member_headers,
            json=RANGE
            | {"filters": [{"field": "status", "op": "eq", "value": "todo"}]},
        )
        assert response.status_code == HTTPStatus.OK, response.text
        assert [event["recordId"] for event in response.json()["events"]] == [
            str(mine.id)
        ]
        ordinary = await client.post(
            ROOT + "/query",
            headers=case.member_headers,
            json={key: value for key, value in RANGE.items() if key != "mapping"},
        )
        assert ordinary.status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)


def test_private_mapping_preserves_field_and_write_acl() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        await disabled_calendar(harness)
        row = await create(
            harness,
            case.admin_id,
            "Event",
            start="2026-10-15T09:00:00Z",
            end="2026-10-15T10:00:00Z",
        )
        await grant(harness, case, denied=("start",))
        hidden = await client.post(
            ROOT + "/query", headers=case.member_headers, json=RANGE
        )
        assert hidden.status_code == HTTPStatus.FORBIDDEN
        await grant(harness, case)
        denied = await client.post(
            ROOT + f"/{row.id}/reschedule",
            headers=case.member_headers,
            json={
                "expectedVersion": row.version,
                "modelRevision": row.model_revision,
                "start": "2026-10-16T09:00:00Z",
                "endExclusive": "2026-10-16T10:00:00Z",
                "mapping": MAPPING,
            },
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN
        saved = await client.post(
            ROOT + f"/{row.id}/reschedule",
            headers=case.admin_headers,
            json={
                "expectedVersion": row.version,
                "modelRevision": row.model_revision,
                "start": "2026-10-16T09:00:00Z",
                "endExclusive": "2026-10-16T10:00:00Z",
                "mapping": MAPPING,
            },
        )
        assert saved.status_code == HTTPStatus.OK, saved.text
        assert saved.json()["values"]["start"] == "2026-10-16T09:00:00Z"
        assert saved.json()["version"] == row.version + 1
        events = await history(harness, row.id)
        assert any(event["type"] == "record.update" for event in events)
        stale = await client.post(
            ROOT + f"/{row.id}/reschedule",
            headers=case.admin_headers,
            json={
                "expectedVersion": row.version,
                "modelRevision": row.model_revision,
                "start": "2026-10-17T09:00:00Z",
                "endExclusive": "2026-10-17T10:00:00Z",
                "mapping": MAPPING,
            },
        )
        assert stale.status_code == HTTPStatus.CONFLICT

    run_http_scenario(scenario)


def test_calendar_selection_is_private_and_does_not_enable_object_view() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        await disabled_calendar(harness)
        before = await client.get("/api/ui/preferences", headers=case.admin_headers)
        assert before.status_code == HTTPStatus.OK
        value = before.json()
        calendar = {
            "objects": [{"objectKey": ENTITY, "mapping": MAPPING}],
            "colorByObject": True,
        }
        saved = await client.put(
            "/api/ui/preferences",
            headers=case.admin_headers,
            json={
                "expectedVersion": value["version"],
                "values": value["values"] | {"calendar": calendar},
            },
        )
        assert saved.status_code == HTTPStatus.OK, saved.text
        reloaded = await client.get("/api/ui/preferences", headers=case.admin_headers)
        assert (
            reloaded.json()["values"]["calendar"]
            == value["values"]["calendar"] | calendar
        )
        other = await client.get("/api/ui/preferences", headers=case.member_headers)
        assert other.json()["values"]["calendar"]["objects"] == []
        descriptor = await client.get(
            f"/api/metadata/objects/{ENTITY}", headers=case.admin_headers
        )
        assert descriptor.json()["ui"]["recordViews"]["calendar"] == {"enabled": False}

    run_http_scenario(scenario)
