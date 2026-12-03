"""Optional view wire reuse leaves bounded coverage and current ACL authoritative."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING

from tests.presentation_support import ENTITY, apply, create, grant, layout, setup
from tests.test_auth_postgres import run_http_scenario

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness


PAGE_SIZE = 50
TOTAL_ROWS = 120


def test_table_fifty_does_not_hide_remaining_calendar_or_board_records() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        await apply(
            harness,
            layouts=(
                layout(
                    ("name", "start", "end", "duration", "allDay", "status", "secret")
                ),
                layout(kind="kanban"),
            ),
        )
        await grant(harness, case, write=True)
        for index in range(TOTAL_ROWS):
            await create(
                harness,
                case.admin_id,
                f"Row {index:03}",
                start="2026-10-07T10:00:00Z",
                end="2026-10-07T11:00:00Z",
            )
        table = await client.post(
            f"/api/views/{ENTITY}/table/query",
            json={"limit": 50},
            headers=case.member_headers,
        )
        assert table.status_code == HTTPStatus.OK, table.text
        page = table.json()
        assert len(page["items"]) == PAGE_SIZE
        known = {
            "policyRevision": page["policyRevision"],
            "modelRevision": page["modelRevision"],
            "payloadRevision": page["payloadRevision"],
            "items": [
                {
                    "id": row["id"],
                    "version": row["version"],
                    "fields": list(row["values"]),
                }
                for row in page["items"]
            ],
        }
        board = await client.post(
            f"/api/views/{ENTITY}/kanban/board",
            json={"knownRecords": known},
            headers=case.member_headers,
        )
        assert board.status_code == HTTPStatus.OK, board.text
        board_data = board.json()
        assert sum(column["count"] for column in board_data["columns"]) == TOTAL_ROWS
        assert any(part["hasMore"] for part in board_data["pages"])
        request = {
            "start": "2026-10-01T00:00:00Z",
            "endExclusive": "2026-11-01T00:00:00Z",
            "knownRecords": known,
        }
        calendar = await client.post(
            f"/api/views/{ENTITY}/calendar/query",
            json=request,
            headers=case.member_headers,
        )
        assert calendar.status_code == HTTPStatus.OK, calendar.text
        events = calendar.json()["events"]
        assert len(events) == TOTAL_ROWS
        assert sum(event.get("reuseValues") is True for event in events) == PAGE_SIZE
        assert sum("values" in event for event in events) == TOTAL_ROWS - PAGE_SIZE
        full = await client.post(
            f"/api/views/{ENTITY}/calendar/query",
            json={
                key: value for key, value in request.items() if key != "knownRecords"
            },
            headers=case.member_headers,
        )
        assert len(calendar.content) < len(full.content)
        # A partial source projection and stale model both fall back to full values.
        known["items"][0]["fields"] = []
        partial = await client.post(
            f"/api/views/{ENTITY}/calendar/query",
            json=request,
            headers=case.member_headers,
        )
        assert (
            sum(event.get("reuseValues") is True for event in partial.json()["events"])
            == PAGE_SIZE - 1
        )
        known["modelRevision"] = "stale"
        stale = await client.post(
            f"/api/views/{ENTITY}/calendar/query",
            json=request,
            headers=case.member_headers,
        )
        assert all("values" in event for event in stale.json()["events"])
        known["modelRevision"] = page["modelRevision"]
        await grant(harness, case, denied=("secret",), write=True)
        denied = await client.post(
            f"/api/views/{ENTITY}/calendar/query",
            json=request,
            headers=case.member_headers,
        )
        assert all(
            "values" in event and "secret" not in event["values"]
            for event in denied.json()["events"]
        )

    run_http_scenario(scenario, timeout=120)
