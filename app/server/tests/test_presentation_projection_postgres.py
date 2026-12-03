"""Presentation-only matching must not hydrate unrelated virtual outputs."""

from __future__ import annotations

from decimal import Decimal
from typing import TYPE_CHECKING, cast
from unittest.mock import AsyncMock, patch

import pytest
from sqlalchemy import event, update

from mp_crm.calculations.i_runtime import ICalculationRuntime
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.models import Permission
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.presentation.coloring import ColoringSpec, ColorRule
from mp_crm.presentation.live_coloring import ColorProjector
from mp_crm.presentation.record_coloring import RecordColoring
from mp_crm.presentation.record_projection import PresentationRecords
from mp_crm.records.filters import parse_filters
from mp_crm.records.naming import physical_table_name
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.storage import record_table
from mp_crm.records.writer import RecordWriter
from tests.presentation_support import ENTITY, apply, create, document, layout, setup
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_identity_postgres import run_identity_scenario
from tests.test_record_projection_postgres import setup_scalar

if TYPE_CHECKING:
    import httpx
    from sqlalchemy.engine import Connection

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_table_keeps_hidden_layout_rule_drivers() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        source = document()
        fields = cast("dict[str, dict[str, object]]", source["fields"])
        fields["amount"]["rules"] = {
            "visible": [{"field": "allDay", "op": "eq", "value": True}]
        }
        fields["status"]["config"] = {
            **cast("dict[str, object]", fields["status"]["config"]),
            "optionRules": [
                {
                    "conditions": [
                        {"field": "start", "op": "lt", "value": {"$field": "end"}}
                    ],
                    "optionKeys": ["todo"],
                }
            ],
        }
        await apply(harness, source, (layout(("name", "amount", "status")),))
        await create(
            harness,
            case.admin_id,
            "Drivers",
            allDay=True,
            start="2026-10-01T00:00:00Z",
            end="2026-10-02T00:00:00Z",
        )
        response = await client.post(
            f"/api/views/{ENTITY}/table/query", json={}, headers=case.admin_headers
        )
        assert response.is_success, response.text
        values = response.json()["items"][0]["values"]
        assert values["allDay"] is True
        assert values["start"].startswith("2026-10-01")
        assert values["end"].startswith("2026-10-02")
        assert "secret" not in values

    run_http_scenario(scenario)


@pytest.mark.parametrize("consumer", ["colors", "live_conditions", "decorate"])
@pytest.mark.parametrize("row_count", [1, 50, 200])
def test_color_matching_does_not_evaluate_virtual_outputs(
    consumer: str, row_count: int
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        reader, definition, row = await setup_scalar(harness)
        writer = await harness.container.get(RecordWriter)
        rows = [
            row,
            *[
                await writer.create(
                    "CalcScalar",
                    {"name": f"Match {index}", "quantity": 2, "price": "3.00"},
                )
                for index in range(row_count - 1)
            ],
        ]
        table = physical_table_name(definition)
        reads: list[str] = []

        def capture(
            _connection: Connection,
            _cursor: object,
            statement: str,
            _parameters: object,
            _context: object,
            _many: bool,  # noqa: FBT001 - SQLAlchemy event signature
        ) -> None:
            if statement.startswith("SELECT") and table in statement:
                reads.append(statement.split("\nFROM", 1)[0])

        runtime = await harness.container.get(ICalculationRuntime)
        authorization = await harness.container.get(RecordAuthorization)
        uow = await harness.container.get(IUnitOfWork)
        filters: list[object] = [{"field": "quantity", "op": "eq", "value": 2}]

        async def operation() -> None:
            decision = await authorization.resolve(admin.id, "CalcScalar")
            if consumer == "colors":
                colors = await RecordColoring(reader).colors(
                    decision,
                    ColoringSpec(rules=(ColorRule("#123456", filters),)),
                    rows,
                )
                assert colors == {item.id: "#123456" for item in rows}
            elif consumer == "decorate":
                spec = ColoringSpec(
                    rules=(
                        *(
                            ColorRule(
                                "#654321",
                                [{"field": "quantity", "op": "eq", "value": value}],
                            )
                            for value in range(10, 16)
                        ),
                        ColorRule("#123456", filters),
                    )
                )
                colors, live = await RecordColoring(reader).decorate(
                    decision, spec, rows
                )
                assert colors == {item.id: "#123456" for item in rows}
                assert live == {}
            else:
                projector = ColorProjector(reader, decision, rows)
                parsed = parse_filters(filters, decision.definition)
                assert await projector.project(filters, parsed) == {
                    item.id: [True] for item in rows
                }
                assert await projector.project(filters, parsed) == {
                    item.id: [True] for item in rows
                }

        engine = harness.database.engine.sync_engine
        event.listen(engine, "before_cursor_execute", capture)
        try:
            with patch.object(
                runtime,
                "read",
                AsyncMock(side_effect=AssertionError("unneeded calculation")),
            ):
                await uow.execute(operation, read=True)
        finally:
            event.remove(engine, "before_cursor_execute", capture)
        assert len(reads) == (row_count + 99) // 100
        for selected in reads:
            assert not any(
                f".{field}" in selected or f'"{field}"' in selected
                for field in (
                    ("name", "price", "total")
                    if consumer == "decorate"
                    else ("name", "price", "quantity", "total")
                )
            )

    run_identity_scenario(scenario)


@pytest.mark.parametrize("result_access", ["hidden", "readable"])
def test_presentation_read_omits_forbidden_virtual_outputs(result_access: str) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        _, _, row = await setup_scalar(harness)
        await permission_rules(
            harness,
            case,
            Permission("CalcScalar", "read", "all"),
            Permission(
                "CalcScalar",
                "read",
                "denied" if result_access == "hidden" else "all",
                "total",
            ),
            Permission("CalcScalar", "read", "denied", "price"),
        )
        await assign_test_role(harness, case)
        runtime = await harness.container.get(ICalculationRuntime)
        authorization = await harness.container.get(RecordAuthorization)
        records = await harness.container.get(PresentationRecords)
        uow = await harness.container.get(IUnitOfWork)

        async def operation() -> None:
            decision = await authorization.resolve(case.member_id, "CalcScalar")
            loaded = await records.read(decision, (row.id,))
            assert len(loaded) == 1
            expected: dict[str, object] = {"name": "Projection", "quantity": 2}
            if result_access == "readable":
                expected["total"] = Decimal("6.00")
            assert loaded[0].values == expected
            assert loaded[0].version == row.version

        with patch.object(
            runtime,
            "read",
            AsyncMock(side_effect=AssertionError("forbidden output calculated"))
            if result_access == "hidden"
            else AsyncMock(wraps=runtime.read),
        ):
            await uow.execute(operation, read=True)

    run_http_scenario(scenario)


@pytest.mark.parametrize("rule_count", [0, 1, 10])
def test_views_request_display_and_clock_fields_without_unrelated_virtuals(
    rule_count: int,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        source = document()
        fields = cast("dict[str, object]", source["fields"])
        fields.update(
            {
                "quantity": {"type": "integer"},
                "caption": {
                    "type": "short_text",
                    "storage": "virtual",
                    "formula": {"enabled": True, "expression": "upper(name)"},
                },
                "unrelated": {
                    "type": "integer",
                    "storage": "virtual",
                    "formula": {"enabled": True, "expression": "quantity / 2"},
                },
            }
        )
        if rule_count:
            rules: list[dict[str, object]] = [
                {
                    "color": "#123456",
                    "filters": [{"field": "amount", "op": "gt", "value": "1000.00"}],
                }
                for _ in range(rule_count - 1)
            ]
            rules.append(
                {
                    "color": "#654321",
                    "filters": [
                        {
                            "field": "start",
                            "op": "lt",
                            "value": {"$context": "current_datetime"},
                        },
                        {
                            "field": "end",
                            "op": "gt",
                            "value": {"$context": "current_datetime"},
                        },
                        {
                            "field": "name",
                            "op": "eq",
                            "value": {"$field": "owner.displayName"},
                        },
                        {"field": "status", "op": "eq", "value": "todo"},
                    ],
                }
            )
            views = cast(
                "dict[str, dict[str, object]]",
                cast("dict[str, object]", source["ui"])["recordViews"],
            )
            for kind in ("table", "kanban", "calendar"):
                views[kind]["coloring"] = {"mode": "conditions", "rules": rules}
        await apply(
            harness,
            source,
            tuple(
                layout(("name", "caption", "status", "amount", "secret"), kind=kind)
                for kind in ("list", "kanban")
            ),
        )
        row = await create(
            harness,
            case.admin_id,
            "First",
            quantity=2,
            amount="1.00",
            start="2026-10-01T00:00:00Z",
            end="2026-10-09T00:00:00Z",
            owner=str(case.admin_id),
        )
        registry = await harness.container.get(Registry)
        async with harness.database.engine.begin() as connection:
            definition = await registry.get(connection, ENTITY)
            table = record_table(definition)
            await connection.execute(
                update(table).where(table.c.record_id == row.id).values(quantity=3)
            )
        for path, query, collection in (
            ("table/query", {}, "items"),
            ("kanban/cards", {"optionKey": "todo"}, "items"),
            (
                "calendar/query",
                {
                    "start": "2026-10-01T00:00:00Z",
                    "endExclusive": "2026-11-01T00:00:00Z",
                    "timeZone": "UTC",
                },
                "events",
            ),
        ):
            with patch.object(
                RecordReader,
                "matching",
                AsyncMock(side_effect=AssertionError("unbatched color predicate")),
            ):
                response = await client.post(
                    f"/api/views/{ENTITY}/{path}",
                    json=query,
                    headers=case.admin_headers,
                )
            assert response.is_success, response.text
            payload = cast("dict[str, object]", response.json())
            [item] = cast("list[dict[str, object]]", payload[collection])
            values = cast("dict[str, object]", item["values"])
            assert values["name"] == "First"
            if path.startswith(("kanban", "table")):
                assert values["caption"] == "FIRST"
            assert "unrelated" not in values
            assert "quantity" not in values
            if rule_count:
                projected = cast("list[dict[str, object]]", item["presentationRules"])
                assert len(projected) == rule_count
                condition = cast("dict[str, object]", projected[-1]["condition"])
                atoms = cast("list[object]", condition["conditions"])
                assert (
                    cast("dict[str, object]", atoms[0])["left"]
                    == "2026-10-01T00:00:00Z"
                )
                assert (
                    cast("dict[str, object]", atoms[1])["left"]
                    == "2026-10-09T00:00:00Z"
                )
                assert atoms[2] is False
                assert atoms[3] is True

    run_http_scenario(scenario)
