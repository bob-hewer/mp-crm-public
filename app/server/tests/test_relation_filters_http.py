"""Relation predicates share ACL, membership and count semantics in both directions."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING

import pytest

from mp_crm.core.access.models import Permission
from mp_crm.core.access.relation_request import RelationAddress, RelationRequest
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.records.reader import RecordReader
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.models import RecordReference
from tests.presentation_support import ENTITY, create, setup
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

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_relation_predicates_respect_visible_membership_and_count() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await apply_test_definitions(harness, relation_documents(owner=True))
        openapi = await client.get("/api/openapi.json", headers=case.admin_headers)
        assert openapi.status_code == HTTPStatus.OK, openapi.text
        writer = await harness.container.get(RecordWriter)
        relations = await harness.container.get(AuthorizedRelations)
        populated = await writer.create("CalcProject", {"name": "Populated"})
        hidden_only = await writer.create("CalcProject", {"name": "Hidden only"})
        empty = await writer.create("CalcProject", {"name": "Empty"})
        visible = await writer.create("CalcItem", {"name": "Visible", "amount": "1"})
        hidden = await writer.create("CalcItem", {"name": "Hidden", "amount": "2"})
        extra = await writer.create("CalcItem", {"name": "Extra", "amount": "3"})
        current = await set_test_project(harness, case.admin_id, visible, populated)
        await relations.mutate(
            case.admin_id,
            RelationRequest(
                RelationAddress(
                    "CalcItem", "owner", RecordReference("CalcItem", visible.id)
                ),
                current.version,
                current.model_revision,
                "set",
                RecordReference("User", case.member_id),
            ),
        )
        await set_test_project(harness, case.admin_id, hidden, hidden_only)
        await set_test_project(harness, case.admin_id, extra, populated)
        await permission_rules(
            harness,
            case,
            Permission("CalcProject", "read", "all"),
            Permission("CalcItem", "read", "own"),
        )
        await assign_test_role(harness, case)

        async def check(
            filters: list[object],
            expected: set[str],
            *,
            admin: bool = False,
            object_key: str = "CalcProject",
        ) -> None:
            headers = case.admin_headers if admin else case.member_headers
            response = await client.post(
                f"/api/records/{object_key}/query",
                headers=headers,
                json={"filters": filters},
            )
            assert response.status_code == HTTPStatus.OK, response.text
            assert {item["id"] for item in response.json()["items"]} == expected
            assert response.json()["total"] == len(expected)
            counted = await client.post(
                f"/api/records/{object_key}/count",
                headers=headers,
                json={"filters": filters},
            )
            assert counted.status_code == HTTPStatus.OK, counted.text
            assert counted.json()["count"] == len(expected)

        has_visible = {
            "field": "items",
            "op": "has",
            "value": {"objectKey": "CalcItem", "recordId": str(visible.id)},
        }
        has_hidden = {
            "field": "items",
            "op": "has",
            "value": {"objectKey": "CalcItem", "recordId": str(hidden.id)},
        }
        await check([has_visible], {str(populated.id)})
        await check([has_hidden], set())
        await check(
            [{**has_hidden, "op": "not_has"}],
            {str(row.id) for row in (populated, hidden_only, empty)},
        )
        await check(
            [{"field": "items", "op": "is_null"}], {str(hidden_only.id), str(empty.id)}
        )
        await check([{"field": "items", "op": "is_not_null"}], {str(populated.id)})
        await check(
            [{"field": "items", "op": "is_not_null"}],
            {str(populated.id), str(hidden_only.id)},
            admin=True,
        )
        await check(
            [
                {
                    "logic": "or",
                    "filters": [
                        has_visible,
                        {"field": "name", "op": "eq", "value": "Empty"},
                    ],
                }
            ],
            {str(populated.id), str(empty.id)},
        )
        await check(
            [
                {
                    "field": "project",
                    "op": "has",
                    "value": {
                        "objectKey": "CalcProject",
                        "recordId": str(populated.id),
                    },
                }
            ],
            {str(visible.id), str(extra.id)},
            admin=True,
            object_key="CalcItem",
        )
        await permission_rules(
            harness,
            case,
            Permission("CalcProject", "read", "all"),
            Permission("CalcItem", "read", "all"),
            Permission("CalcItem", "read", "denied", "project"),
        )
        denied = await client.post(
            "/api/records/CalcProject/query",
            headers=case.member_headers,
            json={"filters": [has_visible]},
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text
        malformed = await client.post(
            "/api/records/CalcProject/query",
            headers=case.admin_headers,
            json={
                "filters": [
                    {
                        "field": "items",
                        "op": "has",
                        "value": {"objectKey": "CalcItem", "recordId": "bad"},
                    }
                ]
            },
        )
        assert malformed.status_code == HTTPStatus.UNPROCESSABLE_CONTENT, malformed.text
        reader = await harness.container.get(RecordReader)
        latest = await reader.get("CalcItem", hidden.id)
        await writer.archive("CalcItem", hidden.id, latest.version)
        await check([has_hidden], set(), admin=True)
        await check(
            [{"field": "items", "op": "is_null"}],
            {str(hidden_only.id), str(empty.id)},
            admin=True,
        )

    run_http_scenario(scenario)


def test_relation_filters_reach_table_kanban_and_calendar() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        wanted = await create(
            harness,
            case.admin_id,
            "Wanted",
            start="2026-09-15T09:00:00Z",
            duration=3600,
        )
        await create(
            harness,
            case.admin_id,
            "Other",
            start="2026-09-15T09:00:00Z",
            duration=3600,
            owner=str(case.member_id),
        )
        filters = [
            {
                "field": "owner",
                "op": "has",
                "value": {"objectKey": "User", "recordId": str(case.admin_id)},
            }
        ]
        root = f"/api/views/{ENTITY}"
        table = await client.post(
            root + "/table/query", headers=case.admin_headers, json={"filters": filters}
        )
        assert table.status_code == HTTPStatus.OK, table.text
        assert [row["id"] for row in table.json()["items"]] == [str(wanted.id)]
        board = await client.post(
            root + "/kanban/columns",
            headers=case.admin_headers,
            json={"filters": filters},
        )
        assert board.status_code == HTTPStatus.OK, board.text
        assert sum(column["count"] for column in board.json()["columns"]) == 1
        cards = await client.post(
            root + "/kanban/cards",
            headers=case.admin_headers,
            json={"filters": filters, "optionKey": "todo"},
        )
        assert cards.status_code == HTTPStatus.OK, cards.text
        assert [row["id"] for row in cards.json()["items"]] == [str(wanted.id)]
        calendar = await client.post(
            root + "/calendar/query",
            headers=case.admin_headers,
            json={
                "filters": filters,
                "start": "2026-09-01T00:00:00Z",
                "endExclusive": "2026-10-01T00:00:00Z",
            },
        )
        assert calendar.status_code == HTTPStatus.OK, calendar.text
        assert [row["recordId"] for row in calendar.json()["events"]] == [
            str(wanted.id)
        ]

    run_http_scenario(scenario)
