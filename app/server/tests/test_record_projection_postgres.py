"""Stored projections avoid virtual work without changing requested calculations."""

from __future__ import annotations

from dataclasses import replace
from decimal import Decimal
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest
from sqlalchemy import event, update

from mp_crm.calculations.errors import CalculationError
from mp_crm.core.access.models import Permission
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.records.errors import RecordError
from mp_crm.records.naming import physical_table_name
from mp_crm.records.projection import RecordProjection
from mp_crm.records.query import RecordQueryPlan
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.selection import RecordSelection, RelatedToBatch
from mp_crm.records.storage import record_table
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.graph import RelationGraph
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_calculations_metadata import scalar_document
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import run_identity_scenario
from tests.test_relation_previews_batch_postgres import documents, reference, seed_edges

if TYPE_CHECKING:
    import httpx
    from sqlalchemy.engine import Connection, ExecutionContext

    from mp_crm.records.models import ObjectDefinition, RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
EXPECTED_TOTAL = Decimal("6.00")
UPDATED_TOTAL = Decimal("27.00")
REQUESTED_QUANTITY = 9


async def setup_scalar(
    harness: IdentityHarness,
    *,
    document: dict[str, object] | None = None,
) -> tuple[RecordReader, ObjectDefinition, RecordResult]:
    if document is None:
        document = scalar_document({"enabled": True, "expression": "quantity * price"})
        fields = cast("dict[str, dict[str, object]]", document["fields"])
        fields["total"]["storage"] = "virtual"
    await apply_test_definitions(harness, [document])
    writer = await harness.container.get(RecordWriter)
    row = await writer.create(
        "CalcScalar", {"name": "Projection", "quantity": 2, "price": "3.00"}
    )
    registry = await harness.container.get(Registry)
    async with harness.database.engine.connect() as connection:
        definition = await registry.get(connection, "CalcScalar")
    return await harness.container.get(RecordReader), definition, row


def test_page_calculates_with_an_equivalent_prepared_definition() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        reader, definition, row = await setup_scalar(harness)
        prepared = replace(definition)
        assert prepared == definition
        assert prepared is not definition
        projection = RecordProjection(
            definition.id,
            frozenset({definition.field("name").id, definition.field("total").id}),
        )
        rows, total = await reader.page(
            RecordQueryPlan(prepared, RecordSelection()), 50, 0, projection
        )
        assert total == 1
        assert len(rows) == 1
        assert rows[0].id == row.id
        assert rows[0].values == {"name": "Projection", "total": EXPECTED_TOTAL}

    run_identity_scenario(scenario)


@pytest.mark.parametrize("method", ["get", "list"])
def test_stored_projection_does_not_read_or_calculate_unrequested_values(
    method: str,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        reader, definition, row = await setup_scalar(harness)
        projection = RecordProjection(
            definition.id, frozenset({definition.field("name").id})
        )
        table_name = physical_table_name(definition)
        reads: list[str] = []

        def capture(
            _connection: Connection,
            _cursor: object,
            statement: str,
            _parameters: object,
            _context: ExecutionContext,
            _many: bool,  # noqa: FBT001 - SQLAlchemy event signature
        ) -> None:
            if statement.startswith("SELECT") and table_name in statement:
                reads.append(statement)

        engine = harness.database.engine.sync_engine
        event.listen(engine, "before_cursor_execute", capture)
        try:
            loaded = (
                await reader.get("CalcScalar", row.id, projection=projection)
                if method == "get"
                else (await reader.list("CalcScalar", 50, 0, projection=projection))[0]
            )
        finally:
            event.remove(engine, "before_cursor_execute", capture)
        assert loaded.values == {"name": "Projection"}
        assert loaded.id == row.id
        assert loaded.version == row.version
        assert len(reads) == 1
        selected = reads[0].split("\nFROM", 1)[0]
        for field in ("price", "quantity", "total"):
            assert f'"{field}"' not in selected
            assert f".{field}" not in selected

    run_identity_scenario(scenario)


@pytest.mark.parametrize("title_access", ["readable", "hidden"])
def test_labels_read_only_title_and_keep_acl_search_and_fresh_computed_title(
    title_access: str,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        document = scalar_document({"enabled": True, "expression": "quantity * price"})
        fields = cast("dict[str, dict[str, object]]", document["fields"])
        fields["total"]["storage"] = "virtual"
        fields["caption"] = {
            "type": "short_text",
            "formula": {"enabled": True, "expression": "upper(name)"},
        }
        document["titleField"] = "caption"
        _, definition, row = await setup_scalar(harness, document=document)
        writer = await harness.container.get(RecordWriter)
        rules = [
            Permission("CalcScalar", "read", "all"),
            Permission("CalcScalar", "read", "denied", "name"),
        ]
        title_readable = title_access == "readable"
        if not title_readable:
            rules.append(Permission("CalcScalar", "read", "denied", "caption"))
        await permission_rules(harness, case, *rules)
        await assign_test_role(harness, case)
        table_name = physical_table_name(definition)
        reads: list[list[str]] = []

        def capture(
            _connection: Connection,
            _cursor: object,
            statement: str,
            _parameters: object,
            context: ExecutionContext,
            _many: bool,  # noqa: FBT001 - SQLAlchemy event signature
        ) -> None:
            if statement.startswith("SELECT") and table_name in statement:
                compiled = context.compiled
                assert compiled is not None
                selected = getattr(compiled.statement, "selected_columns", None)
                assert selected is not None
                keys = list(selected.keys())
                if keys != ["count"]:
                    reads.append(keys)

        engine = harness.database.engine.sync_engine
        event.listen(engine, "before_cursor_execute", capture)
        queries = await harness.container.get(AuthorizedRecordQueries)
        try:
            result = await queries.labels(
                case.member_id,
                "CalcScalar",
                record_ids=(row.id, row.id),
                search="projection" if title_readable else None,
            )
        finally:
            event.remove(engine, "before_cursor_execute", capture)
        assert result["items"] == [
            {
                "id": str(row.id),
                "label": "PROJECTION" if title_readable else str(row.id),
            }
        ]
        assert result["total"] == 1
        assert len(reads) == 1
        assert ("caption" in reads[0]) is title_readable
        assert not {"name", "price", "quantity", "total"} & set(reads[0])
        if not title_readable:
            hidden_search = await queries.labels(
                case.member_id, "CalcScalar", search="projection"
            )
            assert hidden_search["items"] == []
            assert hidden_search["total"] == 0
        else:
            await writer.update("CalcScalar", row.id, row.version, {"name": "Fresh"})
            updated = await queries.labels(
                case.member_id, "CalcScalar", search="fresh", limit=1
            )
            assert updated["items"] == [{"id": str(row.id), "label": "FRESH"}]
            assert updated["total"] == 1

    run_http_scenario(scenario)


def test_virtual_projection_and_full_reads_keep_fresh_calculated_values() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        reader, definition, row = await setup_scalar(harness)
        projection = RecordProjection(
            definition.id, frozenset({definition.field("total").id})
        )
        assert (await reader.get("CalcScalar", row.id, projection=projection)).values[
            "total"
        ] == EXPECTED_TOTAL
        assert (await reader.list("CalcScalar", 50, 0, projection=projection))[
            0
        ].values["total"] == EXPECTED_TOTAL
        full = await reader.get("CalcScalar", row.id)
        assert full.values["name"] == "Projection"
        assert full.values["total"] == EXPECTED_TOTAL
        writer = await harness.container.get(RecordWriter)
        await writer.update(
            "CalcScalar", row.id, row.version, {"quantity": REQUESTED_QUANTITY}
        )
        assert (await reader.get("CalcScalar", row.id, projection=projection)).values[
            "total"
        ] == UPDATED_TOTAL

    run_identity_scenario(scenario)


def test_empty_projection_avoids_virtual_outputs() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        reader, definition, row = await setup_scalar(harness)
        projection = RecordProjection(definition.id, frozenset())
        assert (
            await reader.get("CalcScalar", row.id, projection=projection)
        ).values == {}
        assert (await reader.list("CalcScalar", 50, 0, projection=projection))[
            0
        ].values == {}

    run_identity_scenario(scenario)


def test_archived_virtual_projection_omits_values_without_evaluation() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        reader, _, row = await setup_scalar(harness)
        document = scalar_document({"enabled": True, "expression": "quantity * price"})
        fields = cast("dict[str, dict[str, object]]", document["fields"])
        fields["total"].update({"storage": "virtual", "archived": True})
        await apply_test_definitions(harness, [document])
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            definition = await registry.get(connection, "CalcScalar")
        projection = RecordProjection(
            definition.id, frozenset({definition.field("total").id})
        )
        assert (
            await reader.get("CalcScalar", row.id, projection=projection)
        ).values == {}
        assert (await reader.list("CalcScalar", 50, 0, projection=projection))[
            0
        ].values == {}

    run_identity_scenario(scenario)


@pytest.mark.parametrize("wrong_domain", ["object", "field"])
def test_projection_domain_is_checked_before_the_stored_only_fast_path(
    wrong_domain: str,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        reader, definition, row = await setup_scalar(harness)
        projection = RecordProjection(
            uuid4() if wrong_domain == "object" else definition.id,
            frozenset(
                {uuid4() if wrong_domain == "field" else definition.field("name").id}
            ),
        )
        with pytest.raises(RecordError, match="projection"):
            await reader.get("CalcScalar", row.id, projection=projection)

    run_identity_scenario(scenario)


@pytest.mark.parametrize("field_key", ["name", "virtual"])
def test_grouped_previews_preserve_requested_stored_and_virtual_values(
    field_key: str,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await apply_test_definitions(harness, documents())
        writer = await harness.container.get(RecordWriter)
        anchor = await writer.create("BatchAnchor", {"name": "Anchor"})
        target = await writer.create("BatchTarget", {"name": "Target"})
        await seed_edges(
            harness, "BatchAnchor", "targets", ((reference(anchor), reference(target)),)
        )
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            catalogue = await registry.catalogue(connection)
        relation = RelationGraph(catalogue.definitions).get("BatchAnchor", "targets")
        definition = catalogue.objects["BatchTarget"]
        projection = RecordProjection(
            definition.id, frozenset({definition.field(field_key).id})
        )
        reader = await harness.container.get(RecordReader)
        pages = await reader.related_previews(
            "BatchTarget",
            RelatedToBatch(relation, (reference(anchor),)),
            projection=projection,
        )
        assert pages[anchor.id].total == 1
        values = pages[anchor.id].items[0].values
        if field_key == "name":
            assert values == {"name": "Target"}
        else:
            assert values["virtual"] == 1

    run_identity_scenario(scenario)


def test_grouped_preview_virtual_skips_independent_failure() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        source = documents()
        fields = cast("dict[str, object]", source[1]["fields"])
        fields["quantity"] = {"type": "integer"}
        fields["broken"] = {
            "type": "integer",
            "storage": "virtual",
            "formula": {"enabled": True, "expression": "quantity / 2"},
        }
        await apply_test_definitions(harness, source)
        writer = await harness.container.get(RecordWriter)
        anchor = await writer.create("BatchAnchor", {"name": "Anchor"})
        target = await writer.create("BatchTarget", {"name": "Target", "quantity": 2})
        await seed_edges(
            harness, "BatchAnchor", "targets", ((reference(anchor), reference(target)),)
        )
        registry = await harness.container.get(Registry)
        async with harness.database.engine.begin() as connection:
            catalogue = await registry.catalogue(connection)
            definition = catalogue.objects["BatchTarget"]
            table = record_table(definition)
            await connection.execute(
                update(table).where(table.c.record_id == target.id).values(quantity=3)
            )
        reader = await harness.container.get(RecordReader)
        relation = catalogue.relations.get("BatchAnchor", "targets")
        page = await reader.related_previews(
            "BatchTarget",
            RelatedToBatch(relation, (reference(anchor),)),
            projection=RecordProjection(
                definition.id, frozenset({definition.field("virtual").id})
            ),
        )
        assert page[anchor.id].items[0].values["virtual"] == 1
        assert page[anchor.id].items[0].values["broken"] is None
        with pytest.raises(CalculationError):
            await reader.get("BatchTarget", target.id)

    run_identity_scenario(scenario)
