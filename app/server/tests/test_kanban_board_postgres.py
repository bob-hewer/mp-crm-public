"""Grouped board reads retain existing card semantics with bounded SQL selection."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING, cast

import pytest
from sqlalchemy import event, insert, update

from mp_crm.orm.presentation.tables import positions
from mp_crm.presentation.kanban_queries import KanbanQueries
from mp_crm.presentation.requests import KanbanBoardQuery, KanbanPageQuery
from mp_crm.records.registry import Registry
from mp_crm.records.storage import record_table
from tests.presentation_support import ENTITY, apply, create, document, grant, setup
from tests.test_auth_postgres import run_http_scenario
from tests.test_identity_postgres import run_identity_scenario
from tests.value_assertions import object_items

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
EXPECTED_COLUMNS = 4
PAGE_LIMIT = 50
RECORD_COUNT = 43
MAX_OPTIONS = 1000
HIDDEN_VALUE = "hidden"


@pytest.mark.parametrize("sort_field", [None, "name"])
def test_grouped_board_matches_column_pages_and_selects_once(
    sort_field: str | None,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        source = document()
        kanban = cast(
            "dict[str, object]",
            cast(
                "dict[str, object]",
                cast("dict[str, object]", source["ui"])["recordViews"],
            )["kanban"],
        )
        kanban["coloring"] = {
            "mode": "conditions",
            "rules": [
                {
                    "color": "#123456",
                    "filters": [{"field": "amount", "op": "gte", "value": "1.00"}],
                }
            ],
        }
        await apply(harness, source)
        ranked = await create(harness, admin.id, "Manual first", amount="2.00")
        for index in range(53):
            await create(harness, admin.id, f"Task {index:03}", amount="2.00")
        unassigned = await create(harness, admin.id, "Unassigned")
        registry = await harness.container.get(Registry)
        async with harness.database.engine.begin() as connection:
            definition = await registry.get(connection, ENTITY)
            table = record_table(definition)
            await connection.execute(
                insert(positions).values(
                    object_id=definition.id,
                    status_field_id=definition.field("status").id,
                    record_id=ranked.id,
                    column_key="v:todo",
                    rank_value=1,
                )
            )
            await connection.execute(
                update(table)
                .where(table.c.record_id == unassigned.id)
                .values(status=None)
            )
        statements: list[str] = []

        def capture(
            _connection: object,
            _cursor: object,
            statement: str,
            _parameters: object,
            _context: object,
            _many: object,
        ) -> None:
            statements.append(statement)

        event.listen(
            harness.database.engine.sync_engine, "before_cursor_execute", capture
        )
        queries = await harness.container.get(KanbanQueries)
        try:
            result = await queries.board(
                admin.id,
                ENTITY,
                KanbanBoardQuery(
                    sort_field=sort_field,
                    sort_direction="desc" if sort_field is not None else "asc",
                ),
            )
        finally:
            event.remove(
                harness.database.engine.sync_engine, "before_cursor_execute", capture
            )
        assert sum("row_number() OVER" in statement for statement in statements) == 1
        assert len(object_items(result["columns"])) == EXPECTED_COLUMNS
        pages = object_items(result["pages"])
        assert len(pages) == EXPECTED_COLUMNS
        for page in pages:
            option = cast("str | None", page["optionKey"])
            expected = await queries.cards(
                admin.id,
                ENTITY,
                KanbanPageQuery(
                    option,
                    sort_field=sort_field,
                    sort_direction="desc" if sort_field is not None else "asc",
                ),
            )
            assert {
                key: value for key, value in page.items() if key != "optionKey"
            } == expected
        todo = next(page for page in pages if page["optionKey"] == "todo")
        assert len(object_items(todo["items"])) == PAGE_LIMIT
        assert todo["hasMore"] is True
        if sort_field is None:
            assert object_items(todo["items"])[0]["id"] == str(ranked.id)
        assert all(
            item["presentationColor"] == "#123456"
            for item in object_items(todo["items"])
        )
        filtered = await queries.board(
            admin.id, ENTITY, KanbanBoardQuery(search="no match")
        )
        assert all(
            page["items"] == [] and page["hasMore"] is False
            for page in object_items(filtered["pages"])
        )

    run_identity_scenario(scenario)


def test_board_http_enforces_access_and_field_projection() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        endpoint = f"/api/views/{ENTITY}/kanban/board"
        assert (
            await client.post(endpoint, json={}, headers=case.member_headers)
        ).status_code == HTTPStatus.FORBIDDEN
        await grant(harness, case, scope="own", write=True)
        await create(harness, case.admin_id, "Other", amount="999.00")
        mine = await create(
            harness, case.member_id, "Mine", amount="2.00", secret=HIDDEN_VALUE
        )
        await grant(harness, case, scope="own", denied=("secret",), write=True)
        response = await client.post(endpoint, json={}, headers=case.member_headers)
        assert response.status_code == HTTPStatus.OK, response.text
        result = response.json()
        todo = next(
            column for column in result["columns"] if column["optionKey"] == "todo"
        )
        assert todo["count"] == 1
        assert todo["aggregate"]["value"] == "2.00"
        items = [item for page in result["pages"] for item in page["items"]]
        assert [item["id"] for item in items] == [str(mine.id)]
        assert "secret" not in items[0]["values"]
        assert (
            await client.post(
                endpoint, json={"sortField": "secret"}, headers=case.member_headers
            )
        ).status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)


@pytest.mark.parametrize("column_count", [25, 1000])
def test_board_initial_coverage_and_record_budget(column_count: int) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        source = document()
        fields = cast("dict[str, dict[str, object]]", source["fields"])
        config = cast("dict[str, object]", fields["status"]["config"])
        options = cast("list[dict[str, object]]", config["options"])
        options.extend(
            {"key": f"stage_{index}", "label": str(index), "color": "#123456"}
            for index in range(column_count - len(options))
        )
        await apply(harness, source)
        for index in range(43):
            await create(harness, admin.id, f"Task {index:03}")
        if column_count == MAX_OPTIONS:
            unassigned = await create(harness, admin.id, "No status", status=None)
            assert unassigned.values["status"] is None
        total_columns = column_count + (1 if column_count == MAX_OPTIONS else 0)
        queries = await harness.container.get(KanbanQueries)
        result = await queries.board(admin.id, ENTITY, KanbanBoardQuery())
        pages = object_items(result["pages"])
        if column_count == MAX_OPTIONS:
            unassigned_column = next(
                item
                for item in object_items(result["columns"])
                if item["kind"] == "unassigned"
            )
            assert unassigned_column["labelKey"] == "noStatus"
        assert len(object_items(result["columns"])) == total_columns
        assert len(pages) == min(total_columns, 1000)
        page = next(page for page in pages if page["optionKey"] == "todo")
        expected_limit = min(50, max(1, 1000 // total_columns))
        assert len(object_items(page["items"])) == expected_limit
        assert page["hasMore"] is True
        next_page = await queries.cards(
            admin.id, ENTITY, KanbanPageQuery("todo", offset=expected_limit)
        )
        assert (
            len(object_items(page["items"])) + len(object_items(next_page["items"]))
            == RECORD_COUNT
        )
        assert all(
            page["items"] == []
            for page in pages
            if page["optionKey"] not in {"todo", None}
        )

    run_identity_scenario(scenario)
