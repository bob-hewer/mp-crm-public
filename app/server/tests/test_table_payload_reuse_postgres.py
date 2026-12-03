"""Table wire reuse keeps current selection, ACL and hydration authoritative."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING

import pytest

from tests.presentation_support import ENTITY, apply, create, grant, layout, setup
from tests.test_auth_postgres import run_http_scenario

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
ROOT = f"/api/views/{ENTITY}"


@pytest.mark.parametrize("source", ["kanban", "calendar"])
def test_partial_board_or_calendar_proofs_load_full_current_table(source: str) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        # The table needs a field absent from either card/event projection.
        await apply(
            harness,
            layouts=(layout(("name", "status", "amount", "secret", "startDate")),),
        )
        await grant(harness, case, write=True)
        for name in ("A", "B", "C"):
            await create(
                harness,
                case.admin_id,
                name,
                secret="cached value " * 30,
                start="2026-10-07T10:00:00Z",
                end="2026-10-07T11:00:00Z",
            )
        result = await client.post(
            ROOT + ("/kanban/board" if source == "kanban" else "/calendar/query"),
            headers=case.member_headers,
            json={}
            if source == "kanban"
            else {
                "start": "2026-10-01T00:00:00Z",
                "endExclusive": "2026-11-01T00:00:00Z",
            },
        )
        assert result.status_code == HTTPStatus.OK, result.text
        feed = result.json()
        rows = (
            [row for page in feed["pages"] for row in page["items"]]
            if source == "kanban"
            else feed["events"]
        )
        known = {
            key: feed[key]
            for key in ("policyRevision", "modelRevision", "payloadRevision")
        } | {
            "items": [
                {
                    "id": row.get("id", row.get("recordId")),
                    "version": row.get("version", row.get("recordVersion")),
                    "fields": list(row["values"]),
                }
                for row in rows
            ]
        }
        query: dict[str, object] = {
            "sortField": "name",
            "offset": 1,
            "limit": 1,
            "hydrateRelations": {"fields": []},
        }
        full = await client.post(
            ROOT + "/table/query", headers=case.member_headers, json=query
        )
        partial = await client.post(
            ROOT + "/table/query",
            headers=case.member_headers,
            json={**query, "knownRecords": known},
        )
        assert full.status_code == HTTPStatus.OK, full.text
        assert partial.status_code == HTTPStatus.OK, partial.text
        ordinary = full.json()
        expected = ordinary["items"][0]
        assert expected["values"]["name"] == "B"
        source_proof = next(
            item for item in known["items"] if item["id"] == expected["id"]
        )
        assert set(expected["values"]) - set(source_proof["fields"])
        assert partial.json() == ordinary
        assert "reuseValues" not in partial.json()["items"][0]

        complete = {
            key: ordinary[key]
            for key in ("policyRevision", "modelRevision", "payloadRevision")
        } | {
            "items": [
                {
                    "id": expected["id"],
                    "version": expected["version"],
                    "fields": list(expected["values"]),
                }
            ]
        }
        reused = await client.post(
            ROOT + "/table/query",
            headers=case.member_headers,
            json={**query, "knownRecords": complete},
        )
        assert reused.status_code == HTTPStatus.OK, reused.text
        thin = reused.json()
        assert {key: value for key, value in thin.items() if key != "items"} == {
            key: value for key, value in ordinary.items() if key != "items"
        }
        row = thin["items"][0]
        assert row["reuseValues"] is True
        assert "values" not in row
        assert row["reusedFields"] == list(expected["values"])
        assert row["relationPreviews"] == {}
        assert {
            key: value
            for key, value in row.items()
            if key not in {"reuseValues", "reusedFields"}
        } == {key: value for key, value in expected.items() if key != "values"}
        assert len(reused.content) < len(full.content)

    run_http_scenario(scenario)


def test_table_reuse_keeps_current_acl_selection_and_rejects_stale_proofs() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        await grant(harness, case, write=True)
        protected_value = "private"
        record = await create(harness, case.admin_id, "A", secret=protected_value)
        first = await client.post(
            ROOT + "/table/query", json={}, headers=case.member_headers
        )
        assert first.status_code == HTTPStatus.OK, first.text
        page = first.json()
        known = {
            key: page[key]
            for key in ("policyRevision", "modelRevision", "payloadRevision")
        } | {
            "items": [
                {
                    "id": row["id"],
                    "version": row["version"],
                    "fields": list(row["values"]),
                }
                for row in page["items"]
            ]
        }
        for key in ("policyRevision", "modelRevision", "payloadRevision"):
            stale = await client.post(
                ROOT + "/table/query",
                headers=case.member_headers,
                json={
                    "knownRecords": {
                        **known,
                        key: page["policyRevision"] + 1
                        if key == "policyRevision"
                        else "stale",
                    }
                },
            )
            assert stale.status_code == HTTPStatus.OK, stale.text
            assert stale.json()["items"][0]["values"]["name"] == "A"
            assert "reuseValues" not in stale.json()["items"][0]
        partial = {**known, "items": [{**known["items"][0], "fields": ["name"]}]}
        response = await client.post(
            ROOT + "/table/query",
            json={"knownRecords": partial},
            headers=case.member_headers,
        )
        assert response.status_code == HTTPStatus.OK, response.text
        assert "values" in response.json()["items"][0]
        created = await create(harness, case.admin_id, "B", secret=protected_value)
        expanded = await client.post(
            ROOT + "/table/query",
            json={"knownRecords": known},
            headers=case.member_headers,
        )
        assert expanded.status_code == HTTPStatus.OK, expanded.text
        by_id = {row["id"]: row for row in expanded.json()["items"]}
        assert by_id[str(record.id)]["reuseValues"] is True
        assert by_id[str(created.id)]["values"]["name"] == "B"
        changed = await client.patch(
            f"/api/records/{ENTITY}/{record.id}",
            headers=case.member_headers,
            json={
                "expectedVersion": record.version,
                "modelRevision": page["modelRevision"],
                "values": {"name": "Updated"},
            },
        )
        assert changed.status_code == HTTPStatus.OK, changed.text
        current = await client.post(
            ROOT + "/table/query",
            headers=case.member_headers,
            json={"knownRecords": known},
        )
        assert current.status_code == HTTPStatus.OK, current.text
        by_id = {row["id"]: row for row in current.json()["items"]}
        assert by_id[str(record.id)]["values"]["name"] == "Updated"
        await grant(harness, case, denied=("secret",), write=True)
        denied = await client.post(
            ROOT + "/table/query",
            json={"knownRecords": known},
            headers=case.member_headers,
        )
        assert denied.status_code == HTTPStatus.OK, denied.text
        assert all(
            "values" in row
            and "secret" not in row["values"]
            and "reuseValues" not in row
            for row in denied.json()["items"]
        )
        hidden = await client.post(
            ROOT + "/table/query",
            headers=case.member_headers,
            json={
                "knownRecords": known,
                "filters": [{"field": "name", "op": "eq", "value": "not selected"}],
            },
        )
        assert hidden.status_code == HTTPStatus.OK, hidden.text
        assert hidden.json()["items"] == []
        assert hidden.json()["total"] == 0

    run_http_scenario(scenario)
