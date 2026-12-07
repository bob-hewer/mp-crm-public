"""Presentation-only matching must not hydrate unrelated virtual outputs."""

from __future__ import annotations

import asyncio
import json
from decimal import Decimal
from http import HTTPStatus
from pathlib import Path
from typing import TYPE_CHECKING, cast
from unittest.mock import AsyncMock, patch

import pytest
from sqlalchemy import event, update

from mp_crm.calculations.i_runtime import ICalculationRuntime
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.models import Permission
from mp_crm.core.configuration.resource_documents import payload_files
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.orm.calculations import publication as calculation_publication
from mp_crm.orm.configuration import repository as configuration_repository
from mp_crm.orm.configuration.repository import ConfigurationRepository
from mp_crm.orm.execution.cache_revisions import read_revisions
from mp_crm.orm.presentation.layout_repository import LayoutRepository
from mp_crm.presentation.coloring import ColoringSpec, ColorRule
from mp_crm.presentation.layouts import default_layout
from mp_crm.presentation.live_coloring import ColorProjector
from mp_crm.presentation.record_coloring import RecordColoring
from mp_crm.presentation.record_projection import PresentationRecords
from mp_crm.records.filters import parse_filters
from mp_crm.records.naming import physical_table_name
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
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


async def _table_snapshot(
    client: httpx.AsyncClient, headers: dict[str, str]
) -> tuple[str, dict[str, dict[str, object]]]:
    response = await client.post(
        f"/api/views/{ENTITY}/table/query", json={}, headers=headers
    )
    assert response.is_success, response.text
    page = cast("dict[str, object]", response.json())
    rows = cast("list[dict[str, object]]", page["items"])
    assert page["total"] == len(rows)
    return str(page["modelRevision"]), {str(row["id"]): row for row in rows}


async def _save_table_coloring(
    client: httpx.AsyncClient,
    headers: dict[str, str],
    color: str,
    *,
    expression: str | None = None,
    condition: dict[str, object] | None = None,
) -> None:
    current = await client.get("/api/admin/configuration/export", headers=headers)
    assert current.is_success, current.text
    exported = cast("dict[str, object]", current.json())
    resources = payload_files(cast("dict[str, object]", exported["bundle"]))
    root = Path("objects") / ENTITY
    definition_path = root / "definition.json"
    definition = cast("dict[str, object]", resources[definition_path])
    ui = cast("dict[str, object]", definition["ui"])
    ui["recordViews"] = {
        "table": {
            "enabled": True,
            "coloring": {
                "mode": "conditions",
                "rules": [
                    {
                        "color": color,
                        "filters": [
                            condition
                            or {"field": "doubleQuantity", "op": "gt", "value": 7}
                        ],
                    }
                ],
            },
        },
    }
    changes: dict[str, object] = {str(definition_path): definition}
    if expression is not None:
        fields_path = root / "fields.json"
        edited = cast("dict[str, dict[str, object]]", resources[fields_path])
        edited["doubleQuantity"]["formula"] = {
            "enabled": True,
            "expression": expression,
        }
        changes[str(fields_path)] = edited
    saved = await client.post(
        "/api/admin/configuration/resources",
        json={"expectedRevision": exported["revision"], "changes": changes},
        headers=headers,
    )
    assert saved.is_success, saved.text
    result = cast("dict[str, object]", saved.json())
    assert result["changed"] is True
    assert result["revision"] != exported["revision"]


async def _assert_coloring_source_conflict(
    client: httpx.AsyncClient,
    headers: dict[str, str],
    url: str,
    revision: str,
    layout_path: Path,
) -> None:
    committed_source = await asyncio.to_thread(layout_path.read_bytes)
    local_edit = b'{"localEdit":true}'
    await asyncio.to_thread(layout_path.write_bytes, local_edit)
    try:
        rejected = await client.put(
            url,
            headers=headers,
            json={
                "expectedRevision": revision,
                "coloring": {"mode": "field", "field": "status"},
            },
        )
        assert rejected.status_code == HTTPStatus.CONFLICT, rejected.text
        durable = await client.get(url, headers=headers)
        assert durable.json() == {"revision": revision, "coloring": None}
        assert await asyncio.to_thread(layout_path.read_bytes) == local_edit
    finally:
        await asyncio.to_thread(layout_path.write_bytes, committed_source)


def test_table_coloring_setting_publishes_only_portable_list_resource() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await apply(harness, document())
        first = await create(harness, case.admin_id, "First", amount="10.00")
        # Seed the existing source archive and a legacy authored color.
        await _save_table_coloring(
            client,
            case.admin_headers,
            "#123456",
            condition={"field": "amount", "op": "gt", "value": "7.00"},
        )
        url = f"/api/admin/configuration/objects/{ENTITY}/table-coloring"
        old_model, old_items = await _table_snapshot(client, case.admin_headers)
        assert old_items[str(first.id)]["presentationColor"] == "#123456"

        with (
            patch.object(
                ConfigurationRepository,
                "export",
                side_effect=AssertionError("full export"),
            ),
            patch.object(
                configuration_repository,
                "_changed_layouts",
                side_effect=AssertionError("full layout validation"),
            ),
            patch.object(
                SchemaApplier,
                "preview_definitions",
                side_effect=AssertionError("schema preview"),
            ),
            patch.object(
                SchemaApplier,
                "apply_definitions",
                side_effect=AssertionError("schema publication"),
            ),
        ):
            baseline = await client.get(url, headers=case.admin_headers)
            assert baseline.status_code == HTTPStatus.OK, baseline.text
            assert (
                await client.get(url, headers=case.member_headers)
            ).status_code == HTTPStatus.FORBIDDEN
            assert baseline.json()["coloring"]["rules"][0]["color"] == "#123456"
            transition = {
                "expectedRevision": baseline.json()["revision"],
                "coloring": None,
            }
            cleared = await client.put(url, headers=case.admin_headers, json=transition)
            assert cleared.status_code == HTTPStatus.OK, cleared.text
            assert cleared.json()["changed"] is True
            assert cleared.json()["coloring"] is None
            assert cleared.json()["revision"] != transition["expectedRevision"]
            stale = await client.put(url, headers=case.admin_headers, json=transition)
            assert stale.status_code == HTTPStatus.CONFLICT, stale.text
            malformed = await client.put(
                url,
                headers=case.admin_headers,
                json={
                    "expectedRevision": cleared.json()["revision"],
                    "coloring": {"mode": "field", "field": "missing"},
                },
            )
            assert malformed.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, (
                malformed.text
            )
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            definition = await registry.get(connection, ENTITY)
        # NOTIFY may have reached the browser before shared UI readiness has renewed.
        with patch.object(
            LayoutRepository,
            "prepared",
            AsyncMock(return_value=default_layout(definition, "list")),
        ):
            new_model, new_items = await _table_snapshot(client, case.admin_headers)
        assert new_model == old_model
        assert new_items[str(first.id)]["values"] == old_items[str(first.id)]["values"]
        assert "presentationColor" not in new_items[str(first.id)]

        root = harness.settings.configuration_source_root
        assert root is not None
        layout_path = root / "metadata" / "objects" / ENTITY / "layouts" / "list.json"
        assert json.loads(layout_path.read_text()) == {
            "formatVersion": 3,
            "entity": ENTITY,
            "kind": "list",
            "tableColoring": None,
        }
        assert not (root / ".publication.json").exists()

        await _assert_coloring_source_conflict(
            client, case.admin_headers, url, cleared.json()["revision"], layout_path
        )
        assert not (root / ".publication.json").exists()
        projected = await client.get(
            f"/api/layouts/{ENTITY}/list", headers=case.admin_headers
        )
        assert projected.is_success, projected.text
        assert projected.json()["blocks"]
        assert "tableColoring" not in projected.json()

    run_http_scenario(scenario)


def test_table_coloring_only_preserves_stored_calculations() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        source = document()
        fields = cast("dict[str, object]", source["fields"])
        fields.update(
            {
                "quantity": {"type": "integer"},
                "doubleQuantity": {
                    "type": "integer",
                    "formula": {"enabled": True, "expression": "quantity * 2"},
                },
            }
        )
        # The table is enabled by default even if the source omits recordViews.
        cast("dict[str, object]", source["ui"]).pop("recordViews")
        await apply(harness, source, (layout(("name", "doubleQuantity")),))
        first = await create(harness, case.admin_id, "First", quantity=3)
        second = await create(harness, case.admin_id, "Second", quantity=4)

        old_revision, old_rows = await _table_snapshot(client, case.admin_headers)
        assert set(old_rows) == {str(first.id), str(second.id)}
        async with harness.database.engine.connect() as connection:
            cache_before = await read_revisions(connection)
        materialization = AsyncMock(wraps=calculation_publication.materialize)
        with patch.object(calculation_publication, "materialize", materialization):
            await _save_table_coloring(client, case.admin_headers, "#123456")
            new_revision, new_rows = await _table_snapshot(client, case.admin_headers)
            assert new_revision != old_revision
            assert "presentationColor" not in new_rows[str(first.id)]
            assert new_rows[str(second.id)]["presentationColor"] == "#123456"
            for record_id, row in new_rows.items():
                assert (row["values"], row["version"]) == (
                    old_rows[record_id]["values"],
                    old_rows[record_id]["version"],
                )
            async with harness.database.engine.connect() as connection:
                cache_after = await read_revisions(connection)
            assert cache_after["metadata"] == cache_before["metadata"] + 1
            assert cache_after["ui"] == cache_before["ui"] + 1
            materialization.assert_not_awaited()

            await _save_table_coloring(
                client, case.admin_headers, "#654321", expression="quantity * 3"
            )
            mixed_revision, mixed_rows = await _table_snapshot(
                client, case.admin_headers
            )
            assert mixed_revision != new_revision
            for record, total in ((first, 9), (second, 12)):
                row = mixed_rows[str(record.id)]
                values = cast("dict[str, object]", row["values"])
                assert values["doubleQuantity"] == total
                assert row["presentationColor"] == "#654321"
                assert (
                    row["version"]
                    == cast("int", new_rows[str(record.id)]["version"]) + 1
                )
            materialization.assert_awaited_once()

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
