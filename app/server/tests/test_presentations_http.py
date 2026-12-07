"""Deferred real HTTP + PostgreSQL checks for presentation ACL and shared commands."""

from __future__ import annotations

import asyncio
import json
from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import httpx
import pytest

from mp_crm.bootstrap import create_app
from mp_crm.core.access.models import Permission
from tests.execution_support import history
from tests.presentation_support import ENTITY, apply, create, document, grant, setup
from tests.replay_support import replay_key
from tests.test_access_postgres import assign_test_role, permission_rules
from tests.test_auth_postgres import ORIGIN, run_http_scenario
from tests.test_identity_postgres import run_identity_scenario

HIDDEN_FIELD_VALUE = "hidden"


NINETY_MINUTES_SECONDS = 5400


if TYPE_CHECKING:
    from starlette.types import ASGIApp, Message, Scope

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
ROOT = f"/api/views/{ENTITY}"


def test_views_require_authentication_permission_and_csrf() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        assert (
            await client.get("/api/ui/bootstrap")
        ).status_code == HTTPStatus.UNAUTHORIZED
        case = await setup(client, harness)
        assert (
            await client.post(
                ROOT + "/kanban/columns", json={}, headers=case.member_headers
            )
        ).status_code == HTTPStatus.FORBIDDEN
        assert (
            await client.post(ROOT + "/kanban/columns", json={})
        ).status_code == HTTPStatus.FORBIDDEN
        result = await client.post(
            ROOT + "/kanban/columns", json={}, headers=case.admin_headers
        )
        assert result.status_code == HTTPStatus.OK, result.text
        assert result.headers["cache-control"] == "no-store"

    run_http_scenario(scenario)


def test_table_uses_generic_filters_count_and_projected_layout() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        await grant(harness, case, denied=("secret",))
        await create(
            harness, case.admin_id, "B", amount="2.00", secret=HIDDEN_FIELD_VALUE
        )
        target = await create(
            harness, case.admin_id, "A", amount="1.00", status="in_progress"
        )
        response = await client.post(
            ROOT + "/table/query",
            headers=case.member_headers,
            json={
                "filters": [{"field": "status", "op": "eq", "value": "in_progress"}],
                "sortField": "amount",
                "limit": 1,
            },
        )
        assert response.status_code == HTTPStatus.OK, response.text
        value = response.json()
        assert value["total"] == 1
        assert value["items"][0]["id"] == str(target.id)
        assert "secret" not in json.dumps(value)

    run_http_scenario(scenario)


async def _read_live_colors(
    app: ASGIApp, headers: dict[str, str], command: dict[str, object]
) -> object:
    incoming: asyncio.Queue[Message] = asyncio.Queue()
    outgoing: asyncio.Queue[Message] = asyncio.Queue()
    scope: Scope = {
        "type": "websocket",
        "path": "/api/live",
        "root_path": "",
        "scheme": "ws",
        "query_string": b"",
        "headers": [
            (key.lower().encode(), value.encode())
            for key, value in (headers | {"Origin": ORIGIN}).items()
        ],
        "client": ("127.0.0.1", 12345),
        "server": ("127.0.0.1", 3201),
        "subprotocols": [],
    }
    socket = asyncio.ensure_future(app(scope, incoming.get, outgoing.put))
    try:
        await incoming.put({"type": "websocket.connect"})
        assert (await asyncio.wait_for(outgoing.get(), 5))["type"] == "websocket.accept"
        greeting = await asyncio.wait_for(outgoing.get(), 5)
        assert json.loads(greeting["text"])["type"] == "connected"
        await incoming.put({"type": "websocket.receive", "text": json.dumps(command)})
        while True:
            frame = await asyncio.wait_for(outgoing.get(), 5)
            reply = json.loads(frame["text"])
            if "sequence" not in reply:
                return reply
    finally:
        await incoming.put({"type": "websocket.disconnect", "code": 1000})
        await asyncio.wait_for(socket, 5)


def test_table_colors_projects_only_requested_visible_rows_and_live_rules() -> None:
    async def verify(
        client: httpx.AsyncClient, harness: IdentityHarness, app: ASGIApp
    ) -> None:
        case = await setup(client, harness)
        source = document()
        views = cast(
            "dict[str, object]", cast("dict[str, object]", source["ui"])["recordViews"]
        )
        views["table"] = {
            "enabled": True,
            "coloring": {
                "mode": "conditions",
                "rules": [
                    {
                        "color": "#654321",
                        "filters": [{"field": "secret", "op": "eq", "value": "hidden"}],
                    },
                    {
                        "color": "#123456",
                        "filters": [
                            {
                                "field": "start",
                                "op": "lt",
                                "value": {"$context": "current_datetime"},
                            }
                        ],
                    },
                ],
            },
        }
        await apply(harness, source)
        await grant(harness, case, scope="own", write=True)
        mine = await create(
            harness,
            case.member_id,
            "Mine",
            start="2020-01-01T00:00:00Z",
            secret=HIDDEN_FIELD_VALUE,
        )
        plain = await create(harness, case.member_id, "Plain")
        other = await create(
            harness, case.admin_id, "Other", start="2020-01-01T00:00:00Z"
        )
        await permission_rules(
            harness,
            case,
            Permission(ENTITY, "read", "own"),
            Permission(ENTITY, "read", "denied", "secret"),
        )
        page = await client.post(
            ROOT + "/table/query", json={}, headers=case.member_headers
        )
        assert page.is_success, page.text
        rows = {item["id"]: item for item in page.json()["items"]}
        assert rows[str(mine.id)]["presentationColor"] == "#123456"

        request: dict[str, object] = {
            "type": "table-colors.read",
            "requestId": "visible-table",
            "objectKey": ENTITY,
            "ids": [
                str(mine.id),
                str(other.id),
                str(plain.id),
                str(uuid4()),
                str(mine.id),
            ],
        }
        response = await _read_live_colors(app, case.member_headers, request)
        assert response == {
            "type": "table-colors.result",
            "requestId": "visible-table",
            "items": [
                {
                    "id": str(row.id),
                    "version": row.version,
                    "presentationColor": rows[str(row.id)].get("presentationColor"),
                    "presentationRules": rows[str(row.id)].get("presentationRules", []),
                }
                for row in (mine, plain)
            ],
        }
        assert "#654321" not in json.dumps(response)
        assert await _read_live_colors(
            app, case.member_headers, {**request, "ids": [str(mine.id)] * 101}
        ) == {"type": "table-colors.error", "requestId": "visible-table"}

    async def scenario(harness: IdentityHarness) -> None:
        app = create_app(harness.settings)
        async with (
            app.router.lifespan_context(app),
            httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url=ORIGIN,
                headers={"Origin": ORIGIN},
                trust_env=False,
            ) as client,
        ):
            await verify(client, harness, app)

    run_identity_scenario(scenario, baseline="http")


def test_kanban_own_counts_and_cards_share_sql_row_restrictions() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        await grant(harness, case, scope="own", write=True)
        await create(harness, case.admin_id, "Other", amount="999.00")
        mine = await create(harness, case.member_id, "Mine", amount="2.00")
        result = await client.post(
            ROOT + "/kanban/columns", json={}, headers=case.member_headers
        )
        assert result.status_code == HTTPStatus.OK, result.text
        columns = result.json()["columns"]
        todo = next(item for item in columns if item.get("optionKey") == "todo")
        assert todo["count"] == 1
        assert todo["aggregate"]["value"] == "2.00"
        response = await client.post(
            ROOT + "/kanban/cards",
            json={"optionKey": "todo"},
            headers=case.member_headers,
        )
        assert response.status_code == HTTPStatus.OK
        assert [row["id"] for row in response.json()["items"]] == [str(mine.id)]
        assert response.json()["hasMore"] is False

    run_http_scenario(scenario)


def test_kanban_hidden_sum_is_not_computed_or_serialized() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        await grant(harness, case, denied=("amount",))
        await create(harness, case.admin_id, "Task", amount="123.00")
        response = await client.post(
            ROOT + "/kanban/columns", json={}, headers=case.member_headers
        )
        assert response.status_code == HTTPStatus.OK
        assert all("aggregate" not in column for column in response.json()["columns"])
        assert "amount" not in response.text
        probe = await client.post(
            ROOT + "/kanban/columns",
            headers=case.member_headers,
            json={"filters": [{"field": "amount", "op": "eq", "value": "123.00"}]},
        )
        assert probe.status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)


def test_hidden_status_disables_board_without_leaking_driver_name() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        await grant(harness, case, denied=("status",))
        response = await client.post(
            ROOT + "/kanban/columns", json={}, headers=case.member_headers
        )
        assert response.status_code == HTTPStatus.FORBIDDEN
        metadata = await client.get(
            f"/api/metadata/objects/{ENTITY}", headers=case.member_headers
        )
        assert metadata.status_code == HTTPStatus.OK, metadata.text
        assert metadata.json()["ui"]["recordViews"]["kanban"] == {"enabled": False}

    run_http_scenario(scenario)


def test_create_in_options_and_move_are_distinct_policies() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        board = await client.post(
            ROOT + "/kanban/columns", json={}, headers=case.admin_headers
        )
        assert board.status_code == HTTPStatus.OK, board.text
        forbidden = await client.post(
            ROOT + "/kanban/create",
            headers=case.admin_headers,
            json={
                "modelRevision": board.json()["modelRevision"],
                "optionKey": "done",
                "values": {"name": "Cannot create here"},
            },
        )
        assert forbidden.status_code == HTTPStatus.UNPROCESSABLE_CONTENT
        created = await client.post(
            ROOT + "/kanban/create",
            headers=case.admin_headers,
            json={
                "modelRevision": board.json()["modelRevision"],
                "optionKey": "todo",
                "values": {"name": "Card"},
            },
        )
        assert created.status_code == HTTPStatus.CREATED, created.text
        record = created.json()
        move_headers = {
            **case.admin_headers,
            "Idempotency-Key": replay_key("move-card-done"),
        }
        move_body = {
            "recordId": record["id"],
            "expectedVersion": record["version"],
            "modelRevision": record["modelRevision"],
            "expectedBoardRevision": board.json()["boardRevision"],
            "optionKey": "done",
            "placement": {"kind": "end"},
            "transitionInputs": {"name": "Supplied during transition"},
        }
        moved = await client.post(
            ROOT + "/kanban/move",
            headers=move_headers,
            json=move_body,
        )
        assert moved.status_code == HTTPStatus.OK, moved.text
        assert moved.json()["version"] == record["version"] + 1
        assert set(moved.json()) == {
            "id",
            "version",
            "modelRevision",
            "boardRevision",
            "changed",
        }
        replay = await client.post(
            ROOT + "/kanban/move", headers=move_headers, json=move_body
        )
        assert replay.status_code == HTTPStatus.OK, replay.text
        assert replay.json() == moved.json()
        changed_inputs = await client.post(
            ROOT + "/kanban/move",
            headers=move_headers,
            json=move_body | {"transitionInputs": {"name": "Different input"}},
        )
        assert changed_inputs.status_code == HTTPStatus.CONFLICT
        persisted = await client.get(
            f"/api/records/{ENTITY}/{record['id']}", headers=case.admin_headers
        )
        assert persisted.status_code == HTTPStatus.OK, persisted.text
        assert persisted.json()["values"]["name"] == "Supplied during transition"
        assert persisted.json()["version"] == moved.json()["version"]
        conflict = await client.post(
            ROOT + "/kanban/move",
            headers=move_headers,
            json=move_body | {"optionKey": "todo"},
        )
        assert conflict.status_code == HTTPStatus.CONFLICT

    run_http_scenario(scenario)


def test_kanban_rejects_inaccessible_anchor_and_keeps_moved_record() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        await grant(harness, case, scope="own", write=True)
        other = await create(harness, case.admin_id, "Hidden", status="done")
        mine = await create(harness, case.member_id, "Mine")
        board = await client.post(
            ROOT + "/kanban/columns", json={}, headers=case.member_headers
        )
        assert board.status_code == HTTPStatus.OK, board.text
        response = await client.post(
            ROOT + "/kanban/move",
            headers={
                **case.member_headers,
                "Idempotency-Key": replay_key("hidden-anchor"),
            },
            json={
                "recordId": str(mine.id),
                "expectedVersion": mine.version,
                "modelRevision": mine.model_revision,
                "expectedBoardRevision": board.json()["boardRevision"],
                "optionKey": "done",
                "placement": {"kind": "before", "recordId": str(other.id)},
            },
        )
        assert response.status_code in {403, 404}
        current = await client.get(
            f"/api/records/{ENTITY}/{mine.id}", headers=case.member_headers
        )
        assert current.json()["version"] == mine.version
        assert current.json()["values"]["status"] == "todo"

    run_http_scenario(scenario)


def test_calendar_row_acl_hidden_color_and_title_fallback() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        await grant(harness, case, scope="own", write=True)
        mine = await create(
            harness, case.member_id, "Mine", start="2026-09-15T09:00:00Z", duration=3600
        )
        await create(
            harness, case.admin_id, "Other", start="2026-09-15T09:00:00Z", duration=3600
        )
        await permission_rules(
            harness,
            case,
            Permission(ENTITY, "read", "own"),
            Permission(ENTITY, "read", "denied", "status"),
            Permission(ENTITY, "read", "denied", "name"),
        )
        response = await client.post(
            ROOT + "/calendar/query",
            headers=case.member_headers,
            json={
                "start": "2026-09-15T00:00:00Z",
                "endExclusive": "2026-09-16T00:00:00Z",
                "timeZone": "UTC",
            },
        )
        assert response.status_code == HTTPStatus.OK, response.text
        (event,) = response.json()["events"]
        assert event["recordId"] == str(mine.id)
        assert event["title"] == str(mine.id)
        assert "color" not in event

    run_http_scenario(scenario)


@pytest.mark.parametrize("all_day", [False, True])
def test_calendar_reschedule_uses_writer_version_calculations_and_audit(
    *,
    all_day: bool,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        configured = document()
        cast("dict[str, object]", configured["fields"])["displayMode"] = {
            "type": "short_text",
            "formula": {"enabled": True, "expression": 'allDay ? "All" : "Timed"'},
        }
        await apply(harness, configured)
        row = await create(
            harness,
            case.admin_id,
            "Meeting",
            start="2026-09-15T09:00:00Z",
            duration=3600,
        )
        response = await client.post(
            ROOT + f"/calendar/{row.id}/reschedule",
            headers=case.admin_headers,
            json={
                "expectedVersion": row.version,
                "modelRevision": row.model_revision,
                "start": "2026-09-15T12:00:00+03:00",
                "endExclusive": "2026-09-15T13:30:00+03:00",
                "allDay": all_day,
            },
        )
        assert response.status_code == HTTPStatus.OK, response.text
        updated = response.json()
        assert updated["version"] == row.version + 1
        # All-day switches normalize to calendar-day boundaries in the request's
        # default UTC zone; timed reschedules preserve their exact instants.
        assert updated["values"]["duration"] == (
            86400 if all_day else NINETY_MINUTES_SECONDS
        )
        assert updated["values"]["start"] == (
            "2026-09-15T00:00:00Z" if all_day else "2026-09-15T09:00:00Z"
        )
        assert updated["values"]["end"] == (
            "2026-09-16T00:00:00Z" if all_day else "2026-09-15T10:30:00Z"
        )
        assert updated["values"]["displayMode"] == ("All" if all_day else "Timed")
        # Journal adapter belongs to the common record path, not this HTTP handler.
        events = await history(harness, row.id)
        assert any(item["type"] == "record.update" for item in events)
        stale = await client.post(
            ROOT + f"/calendar/{row.id}/reschedule",
            headers=case.admin_headers,
            json={
                "expectedVersion": row.version,
                "modelRevision": row.model_revision,
                "start": "2026-09-15T09:00:00Z",
                "endExclusive": "2026-09-15T10:00:00Z",
                "allDay": False,
            },
        )
        assert stale.status_code == HTTPStatus.CONFLICT

    run_http_scenario(scenario)


def test_calendar_read_permission_does_not_allow_reschedule() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        await grant(harness, case)
        row = await create(
            harness,
            case.admin_id,
            "Read-only event",
            start="2026-09-15T09:00:00Z",
            duration=3600,
        )
        feed = await client.post(
            ROOT + "/calendar/query",
            headers=case.member_headers,
            json={
                "start": "2026-09-15T00:00:00Z",
                "endExclusive": "2026-09-16T00:00:00Z",
                "timeZone": "UTC",
            },
        )
        assert feed.status_code == HTTPStatus.OK, feed.text
        assert [event["recordId"] for event in feed.json()["events"]] == [str(row.id)]
        denied = await client.post(
            ROOT + f"/calendar/{row.id}/reschedule",
            headers=case.member_headers,
            json={
                "expectedVersion": row.version,
                "modelRevision": row.model_revision,
                "start": "2026-09-15T10:00:00Z",
                "endExclusive": "2026-09-15T11:00:00Z",
            },
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text
        unchanged = await client.get(
            f"/api/records/{ENTITY}/{row.id}", headers=case.admin_headers
        )
        assert unchanged.status_code == HTTPStatus.OK
        assert unchanged.json()["version"] == row.version
        assert unchanged.json()["values"]["start"] == "2026-09-15T09:00:00Z"

    run_http_scenario(scenario)


def test_calendar_query_keeps_dst_instants_missing_end_and_range_limit() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        await grant(harness, case)
        crossing = await create(
            harness,
            case.admin_id,
            "Fall DST",
            start="2026-10-25T00:30:00Z",
            duration=7200,
        )
        open_end = await create(
            harness,
            case.admin_id,
            "No end",
            start="2026-10-25T01:30:00Z",
            duration=None,
        )
        default_end = await create(
            harness,
            case.admin_id,
            "Default end",
            start="2026-10-25T01:30:00Z",
        )
        feed = await client.post(
            ROOT + "/calendar/query",
            headers=case.member_headers,
            json={
                "start": "2026-10-24T00:00:00+02:00",
                "endExclusive": "2026-10-26T00:00:00+01:00",
                "timeZone": "Europe/Berlin",
            },
        )
        assert feed.status_code == HTTPStatus.OK, feed.text
        events = {event["recordId"]: event for event in feed.json()["events"]}
        assert events[str(crossing.id)]["start"] == "2026-10-25T00:30:00Z"
        assert events[str(crossing.id)]["endExclusive"] == "2026-10-25T02:30:00Z"
        assert events[str(open_end.id)]["start"] == "2026-10-25T01:30:00Z"
        assert "endExclusive" not in events[str(open_end.id)]
        assert events[str(default_end.id)]["endExclusive"] == "2026-10-25T02:00:00Z"
        too_large = await client.post(
            ROOT + "/calendar/query",
            headers=case.member_headers,
            json={
                "start": "2026-01-01T00:00:00Z",
                "endExclusive": "2027-01-03T00:00:00Z",
                "timeZone": "Europe/Berlin",
            },
        )
        assert too_large.status_code == HTTPStatus.UNPROCESSABLE_CONTENT

    run_http_scenario(scenario)


def test_kanban_card_sort_uses_record_query_permissions() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        await grant(harness, case, denied=("secret",))
        first = await create(harness, case.admin_id, "Alpha")
        last = await create(harness, case.admin_id, "Zulu")
        query = {"optionKey": "todo", "sortField": "name", "sortDirection": "desc"}
        cards = await client.post(
            ROOT + "/kanban/cards", headers=case.member_headers, json=query
        )
        assert cards.status_code == HTTPStatus.OK, cards.text
        assert [row["id"] for row in cards.json()["items"]] == [
            str(last.id),
            str(first.id),
        ]
        denied = await client.post(
            ROOT + "/kanban/cards",
            headers=case.member_headers,
            json=query | {"sortField": "secret"},
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text

    run_http_scenario(scenario)


def test_calendar_card_values_use_read_projection() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        await grant(harness, case, denied=("secret",))
        row = await create(
            harness,
            case.admin_id,
            "Calendar card",
            start="2026-10-25T00:30:00Z",
            duration=NINETY_MINUTES_SECONDS,
            secret=HIDDEN_FIELD_VALUE,
        )
        feed = await client.post(
            ROOT + "/calendar/query",
            headers=case.member_headers,
            json={
                "start": "2026-10-24T00:00:00Z",
                "endExclusive": "2026-10-26T00:00:00Z",
            },
        )
        assert feed.status_code == HTTPStatus.OK, feed.text
        event = next(
            item for item in feed.json()["events"] if item["recordId"] == str(row.id)
        )
        assert event["values"]["duration"] == NINETY_MINUTES_SECONDS
        assert event["values"]["start"] == "2026-10-25T00:30:00Z"
        assert "secret" not in event["values"]

    run_http_scenario(scenario)


def test_calendar_hidden_mapping_and_invalid_timezone_fail_closed() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        await grant(harness, case, denied=("duration",))
        request = {
            "start": "2026-09-15T00:00:00Z",
            "endExclusive": "2026-09-16T00:00:00Z",
        }
        assert (
            await client.post(
                ROOT + "/calendar/query", headers=case.member_headers, json=request
            )
        ).status_code == HTTPStatus.FORBIDDEN
        assert (
            await client.post(
                ROOT + "/calendar/query",
                headers=case.admin_headers,
                json=request | {"timeZone": "Not/A_Real_Zone"},
            )
        ).status_code == HTTPStatus.UNPROCESSABLE_CONTENT

    run_http_scenario(scenario)


def test_preferences_and_navigation_stay_private_and_current() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        before = await client.get("/api/ui/bootstrap", headers=case.member_headers)
        assert before.status_code == HTTPStatus.OK
        assert before.json()["navigation"]["entries"] == []
        response = await client.put(
            "/api/ui/preferences",
            headers=case.member_headers,
            json={"expectedVersion": 0, "values": {"theme": "dark"}},
        )
        assert response.status_code == HTTPStatus.OK
        assert response.json()["version"] == 1
        assert (
            await client.get("/api/ui/preferences", headers=case.admin_headers)
        ).json()["values"]["theme"] == "system"
        assert (
            await client.put(
                "/api/ui/preferences",
                headers=case.member_headers,
                json={
                    "expectedVersion": 1,
                    "values": {},
                    "actorId": str(case.admin_id),
                },
            )
        ).status_code == HTTPStatus.UNPROCESSABLE_CONTENT
        await grant(harness, case)
        current = await client.get("/api/ui/bootstrap", headers=case.member_headers)
        assert current.status_code == HTTPStatus.OK, current.text
        entries = current.json()["navigation"]["entries"]
        assert [entry["objectKey"] for entry in entries] == [ENTITY]
        assert entries[0]["folder"] == "Work"
        assert current.json()["preferences"]["values"]["theme"] == "dark"
        assert current.json()["dashboard"] == {"widgets": []}
        await assign_test_role(harness, case, enabled=False)
        assert (
            await client.get("/api/ui/navigation", headers=case.member_headers)
        ).json()["entries"] == []

    run_http_scenario(scenario)


def test_record_pane_preference_http_round_trip_and_strict_validation() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        await grant(harness, case, write=True)
        row = await create(harness, case.member_id, "Preference boundary")
        widths = (400, 560, 1600)
        for expected_version, width in enumerate(widths):
            saved = await client.put(
                "/api/ui/preferences",
                headers=case.member_headers,
                json={
                    "expectedVersion": expected_version,
                    "values": {
                        "records": {ENTITY: {"paneWidth": width, "view": "table"}}
                    },
                },
            )
            assert saved.status_code == HTTPStatus.OK, saved.text
            current = await client.get(
                "/api/ui/preferences", headers=case.member_headers
            )
            assert current.json()["values"]["records"][ENTITY]["paneWidth"] == width
            record = await client.get(
                f"/api/records/{ENTITY}/{row.id}", headers=case.member_headers
            )
            assert record.json()["version"] == row.version
        for settings in (
            {"paneWidth": True},
            {"paneWidth": 1601},
            {"paneWidth": "480"},
            {"cardMode": "unknown"},
        ):
            rejected = await client.put(
                "/api/ui/preferences",
                headers=case.member_headers,
                json={"expectedVersion": 3, "values": {"records": {ENTITY: settings}}},
            )
            assert rejected.status_code == HTTPStatus.UNPROCESSABLE_CONTENT, (
                rejected.text
            )
        assert (
            await client.get("/api/ui/preferences", headers=case.member_headers)
        ).json()["version"] == len(widths)

    run_http_scenario(scenario)


def test_layouts_hide_denied_fields_without_disclosing_source_revision() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        await grant(harness, case, denied=("secret", "amount"))
        result = await client.get(
            f"/api/layouts/{ENTITY}/kanban", headers=case.member_headers
        )
        assert result.status_code == HTTPStatus.OK, result.text
        assert result.json()["fields"] == ["name", "status"]
        assert "secret" not in result.text
        assert "amount" not in result.text
        bad = await client.get(
            f"/api/layouts/{ENTITY}/unknown", headers=case.member_headers
        )
        assert bad.status_code == HTTPStatus.UNPROCESSABLE_CONTENT

    run_http_scenario(scenario)


def test_search_and_filters_match_across_views_without_hidden_field_or_row_leaks() -> (
    None
):
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        await grant(harness, case, scope="own", write=True)
        dates = {"start": "2026-09-20T10:00:00Z", "end": "2026-09-20T11:00:00Z"}
        target = await create(
            harness, case.member_id, "Needle%_", amount="2.00", **dates
        )
        hidden_search_value = "Needle%_"
        await create(
            harness, case.member_id, "Unrelated", secret=hidden_search_value, **dates
        )
        await create(harness, case.admin_id, "Needle%_", amount="999.00", **dates)
        await create(harness, case.member_id, "Needle%_", status="done", **dates)
        # SQL wildcards are literal, and the same filter must constrain all feeds.
        await create(harness, case.member_id, "NeedleXX", **dates)
        await grant(harness, case, scope="own", denied=("secret",), write=True)
        selection = {
            "search": "  needle%_  ",
            "filters": [{"field": "status", "op": "eq", "value": "todo"}],
        }
        for path, extra, collection, id_key in (
            ("/table/query", {}, "items", "id"),
            ("/kanban/cards", {"optionKey": "todo"}, "items", "id"),
            (
                "/calendar/query",
                {
                    "start": "2026-09-01T00:00:00Z",
                    "endExclusive": "2026-10-01T00:00:00Z",
                    "timeZone": "UTC",
                },
                "events",
                "recordId",
            ),
        ):
            response = await client.post(
                ROOT + path, json={**selection, **extra}, headers=case.member_headers
            )
            assert response.status_code == HTTPStatus.OK, response.text
            assert [row[id_key] for row in response.json()[collection]] == [
                str(target.id)
            ]
            empty = await client.post(
                ROOT + path,
                json={**selection, **extra, "search": "absent"},
                headers=case.member_headers,
            )
            assert empty.status_code == HTTPStatus.OK, empty.text
            assert empty.json()[collection] == []
        response = await client.post(
            ROOT + "/kanban/columns", json=selection, headers=case.member_headers
        )
        assert response.status_code == HTTPStatus.OK, response.text
        columns = response.json()["columns"]
        assert sum(column["count"] for column in columns) == 1
        todo = next(column for column in columns if column["optionKey"] == "todo")
        assert todo["aggregate"]["value"] == "2.00"
        invalid = await client.post(
            ROOT + "/calendar/query",
            headers=case.member_headers,
            json={
                "start": "2026-09-01",
                "endExclusive": "2026-10-01",
                "search": "x" * 201,
            },
        )
        assert invalid.status_code == HTTPStatus.UNPROCESSABLE_CONTENT

    run_http_scenario(scenario)


def test_kanban_create_replays_without_duplicate_and_keeps_acl_and_payload_fences() -> (
    None
):
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        board = await client.post(
            ROOT + "/kanban/columns", json={}, headers=case.admin_headers
        )
        assert board.status_code == HTTPStatus.OK, board.text
        body = {
            "modelRevision": board.json()["modelRevision"],
            "optionKey": "todo",
            "values": {"name": "Create once", "status": "todo"},
        }
        headers = case.admin_headers | {
            "Idempotency-Key": replay_key("kanban-create-once")
        }
        first = await client.post(ROOT + "/kanban/create", json=body, headers=headers)
        assert first.status_code == HTTPStatus.CREATED, first.text
        replay = await client.post(ROOT + "/kanban/create", json=body, headers=headers)
        assert replay.status_code == HTTPStatus.CREATED, replay.text
        assert replay.json() == first.json()
        changed = await client.post(
            ROOT + "/kanban/create",
            headers=headers,
            json=body | {"values": {"name": "Changed", "status": "todo"}},
        )
        assert changed.status_code == HTTPStatus.CONFLICT, changed.text
        denied = await client.post(
            ROOT + "/kanban/create",
            json=body,
            headers=case.member_headers
            | {"Idempotency-Key": replay_key("kanban-create-once")},
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text
        cards = await client.post(
            ROOT + "/kanban/cards",
            json={"optionKey": "todo"},
            headers=case.admin_headers,
        )
        assert cards.status_code == HTTPStatus.OK, cards.text
        assert [item["id"] for item in cards.json()["items"]] == [first.json()["id"]]
        another = await client.post(
            ROOT + "/kanban/create",
            json=body,
            headers=case.admin_headers
            | {"Idempotency-Key": replay_key("another-create")},
        )
        assert another.status_code == HTTPStatus.CREATED, another.text
        assert another.json()["id"] != first.json()["id"]

    run_http_scenario(scenario)
