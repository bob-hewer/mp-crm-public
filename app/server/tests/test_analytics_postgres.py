"""Real SQL aggregates preserve exact values, ACL, scope and bounded output."""

from __future__ import annotations

import logging
from datetime import UTC, datetime
from decimal import Decimal
from http import HTTPStatus
from time import perf_counter
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest
from sqlalchemy import event

from mp_crm.core.access.models import Permission
from mp_crm.presentation.analytics import MAX_GROUPS
from mp_crm.presentation.analytics_queries import AnalyticsQueries
from mp_crm.records.registry import Registry
from mp_crm.records.storage import identity_table, record_table
from mp_crm.records.writer import RecordWriter
from tests.presentation_support import ENTITY, create, grant, setup
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_analytics_widgets import dashboard
from tests.test_auth_postgres import run_http_scenario
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_collaboration_http import KEY as FEED_KEY
from tests.test_collaboration_http import definition as feed_definition

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
FIXTURE_ROWS = 4
FILLED_ROWS = 3
ROOT = f"/api/analytics/{ENTITY}/aggregate"


def result(response: httpx.Response) -> list[dict[str, object]]:
    assert response.status_code == HTTPStatus.OK, response.text
    return cast("list[dict[str, object]]", response.json()["items"])


def test_exact_decimal_null_zero_empty_and_grouping() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        await create(harness, case.admin_id, "First", amount="0.10")
        await create(harness, case.admin_id, "Second", amount="0.20")
        await create(harness, case.admin_id, "Zero", amount="0.00", status="done")
        await create(harness, case.admin_id, "Null", amount=None, status="in_progress")
        for aggregate, expected in (
            ("sum", "0.30"),
            ("avg", "0.10"),
            ("min", "0"),
            ("max", "0.20"),
        ):
            rows = result(
                await client.post(
                    ROOT,
                    headers=case.admin_headers,
                    json={"aggregate": aggregate, "field": "amount"},
                )
            )
            assert Decimal(str(rows[0]["value"])) == Decimal(expected)
            assert rows[0]["rows"] == FIXTURE_ROWS
            assert rows[0]["nonNull"] == FILLED_ROWS
        groups = result(
            await client.post(
                ROOT,
                headers=case.admin_headers,
                json={"aggregate": "sum", "field": "amount", "groupBy": "status"},
            )
        )
        by_status = {str(item["group"]): item for item in groups}
        assert by_status["in_progress"]["value"] is None
        assert Decimal(str(by_status["done"]["value"])) == 0
        for aggregate, expected in (("sum", None), ("count", "0")):
            rows = result(
                await client.post(
                    ROOT,
                    headers=case.admin_headers,
                    json={
                        "aggregate": aggregate,
                        **({"field": "amount"} if aggregate == "sum" else {}),
                        "filters": [{"field": "name", "op": "eq", "value": "Missing"}],
                    },
                )
            )
            assert rows[0]["value"] == expected
            assert rows[0]["rows"] == 0

    run_http_scenario(scenario)


def test_row_field_filter_acl_and_record_scope_cannot_expand() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        mine = await create(
            harness, case.admin_id, "Mine", amount="12.30", owner=str(case.member_id)
        )
        foreign = await create(
            harness, case.admin_id, "Foreign", amount="999.99", owner=str(case.admin_id)
        )
        await grant(harness, case, scope="own", denied=("secret",))
        rows = result(
            await client.post(
                ROOT,
                headers=case.member_headers,
                json={"aggregate": "sum", "field": "amount"},
            )
        )
        assert Decimal(str(rows[0]["value"])) == Decimal("12.30")
        for request in (
            {"aggregate": "min", "field": "secret"},
            {"groupBy": "secret"},
            {"filters": [{"field": "secret", "op": "is_null"}]},
            {"field": "missing"},
        ):
            response = await client.post(
                ROOT, headers=case.member_headers, json=request
            )
            assert response.status_code == HTTPStatus.FORBIDDEN, response.text
        rows = result(
            await client.post(
                ROOT,
                headers=case.member_headers,
                json={"scope": {"objectKey": ENTITY, "recordId": str(mine.id)}},
            )
        )
        assert rows[0]["value"] == "1"
        denied = await client.post(
            ROOT,
            headers=case.member_headers,
            json={"scope": {"objectKey": ENTITY, "recordId": str(foreign.id)}},
        )
        assert denied.status_code == HTTPStatus.NOT_FOUND, denied.text
        # A client-total scoped on the owner relation uses the same ACL filter compiler.
        rows = result(
            await client.post(
                ROOT,
                headers=case.admin_headers,
                json={
                    "aggregate": "sum",
                    "field": "amount",
                    "scope": {
                        "objectKey": "User",
                        "recordId": str(case.member_id),
                        "relationField": "owner",
                    },
                },
            )
        )
        assert Decimal(str(rows[0]["value"])) == Decimal("12.30")

    run_http_scenario(scenario)


@pytest.mark.parametrize("size", [123, 10_000])
def test_server_aggregate_does_not_materialize_record_pages(size: int) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        registry = await harness.container.get(Registry)
        identities = [uuid4() for _ in range(size)]
        now = datetime.now(UTC)
        # Fixture construction bypasses per-record HTTP work; the query under test
        # remains the normal authorized application operation.
        async with harness.database.engine.begin() as connection:
            definition = await registry.get(connection, ENTITY)
            await connection.execute(
                identity_table.insert(),
                [
                    {
                        "id": identity,
                        "object_id": definition.id,
                        "version": 1,
                        "created_at": now,
                        "updated_at": now,
                    }
                    for identity in identities
                ],
            )
            await connection.execute(
                record_table(definition).insert(),
                [
                    {
                        "record_id": identity,
                        "name": f"Row {index}",
                        "amount": Decimal("0.10"),
                        "status": "todo",
                    }
                    for index, identity in enumerate(identities)
                ],
            )
        analytics = await harness.container.get(AnalyticsQueries)
        statements: list[str] = []

        def before_cursor(
            _connection: object,
            _cursor: object,
            statement: str,
            _parameters: object,
            _context: object,
            _many: object,
        ) -> None:
            statements.append(statement)

        event.listen(
            harness.database.engine.sync_engine, "before_cursor_execute", before_cursor
        )
        started = perf_counter()
        try:
            value = await analytics.aggregate(
                case.admin_id, ENTITY, "sum", "amount", None, []
            )
        finally:
            event.remove(
                harness.database.engine.sync_engine,
                "before_cursor_execute",
                before_cursor,
            )
        elapsed = perf_counter() - started
        rows = cast("list[dict[str, object]]", value["items"])
        assert len(rows) == 1
        assert Decimal(str(rows[0]["value"])) == Decimal(size) / 10
        assert rows[0]["rows"] == size
        aggregate_sql = [query for query in statements if "sum(" in query.lower()]
        assert len(aggregate_sql) == 1
        assert not any(" LIMIT " in query.upper() for query in aggregate_sql)
        logging.getLogger(__name__).info(
            "analytics fixture=%s SQL aggregates=%s output_rows=%s seconds=%.4f",
            size,
            len(aggregate_sql),
            len(rows),
            elapsed,
        )
        grouped = await analytics.aggregate(
            case.admin_id, ENTITY, "count", None, "name", []
        )
        assert grouped["truncated"] is True
        assert len(cast("list[dict[str, object]]", grouped["items"])) == MAX_GROUPS

    run_http_scenario(scenario, timeout=120)


def test_dashboard_private_revision_conflicts_and_reload() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        initial = await client.get("/api/ui/preferences", headers=case.member_headers)
        state = initial.json()
        value = dashboard()
        saved = await client.put(
            "/api/ui/preferences",
            headers=case.member_headers,
            json={
                "expectedVersion": state["version"],
                "values": state["values"] | {"dashboard": value},
            },
        )
        assert saved.status_code == HTTPStatus.OK, saved.text
        assert saved.json()["values"]["dashboard"] == value
        reread = await client.get("/api/ui/preferences", headers=case.member_headers)
        assert reread.json()["values"]["dashboard"] == value
        conflict = await client.put(
            "/api/ui/preferences",
            headers=case.member_headers,
            json={"expectedVersion": state["version"], "values": state["values"]},
        )
        assert conflict.status_code == HTTPStatus.CONFLICT
        owner = await client.get("/api/ui/preferences", headers=case.admin_headers)
        assert "dashboard" not in owner.json()["values"]

    run_http_scenario(scenario)


def test_global_activity_uses_feed_rights_current_row_filters_and_field_identity() -> (
    None
):
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await apply_test_definitions(harness, [feed_definition()])
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(FEED_KEY, {"name": "Visible", "secret": "PRIVATE"})
        row = await writer.update(
            FEED_KEY, row.id, row.version, {"name": "Changed", "secret": "PRIVATE2"}
        )
        for index in range(55):
            row = await writer.update(
                FEED_KEY, row.id, row.version, {"secret": f"PRIVATE{index + 3}"}
            )
        await permission_rules(
            harness,
            case,
            Permission(FEED_KEY, "read", "all"),
            Permission(FEED_KEY, "read_feed", "all"),
            Permission(FEED_KEY, "read", "denied", "secret"),
        )
        await assign_test_role(harness, case)
        url = f"/api/analytics/{FEED_KEY}/activity"
        response = await client.post(url, headers=case.member_headers, json={})
        rows = result(response)
        assert rows
        assert all(
            set(cast("list[str]", item["fields"])) <= {"name", "body", "files"}
            for item in rows
        )
        assert "PRIVATE" not in response.text
        empty = await client.post(
            url,
            headers=case.member_headers,
            json={"filters": [{"field": "name", "op": "eq", "value": "Missing"}]},
        )
        assert result(empty) == []
        denied = await client.post(
            url,
            headers=case.member_headers,
            json={"filters": [{"field": "secret", "op": "is_not_null"}]},
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN
        await permission_rules(harness, case, Permission(FEED_KEY, "read", "all"))
        denied_feed = await client.post(url, headers=case.member_headers, json={})
        assert denied_feed.status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)
