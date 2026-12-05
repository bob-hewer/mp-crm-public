"""Trusted reader roots avoid rereads; arbitrary rows remain canonical inputs."""

from __future__ import annotations

import asyncio
import hashlib
import json
from dataclasses import replace
from datetime import UTC, datetime
from decimal import Decimal
from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest
from sqlalchemy import update

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.calculations.engine import MAX_RECORDS, CalculationEngine
from mp_crm.calculations.errors import CalculationError, CalculationLimitError
from mp_crm.calculations.i_runtime import ICalculationRuntime
from mp_crm.calculations.interpreter import Budget
from mp_crm.core.access.models import Permission
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.records.definitions import parse_definition
from mp_crm.records.models import RecordResult
from mp_crm.records.projection import RecordProjection
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.repository import RecordRepository
from mp_crm.records.selection import RecordSelection, RelatedToBatch
from mp_crm.records.serialization import record_payload
from mp_crm.records.storage import identity_table, record_table
from mp_crm.records.writer import RecordWriter
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_calculation_read_path_postgres import CalculationProbe
from tests.test_calculations_metadata import MemorySource, scalar_document
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import run_identity_scenario
from tests.test_record_projection_postgres import setup_scalar
from tests.test_relation_previews_batch_postgres import documents, reference, seed_edges

if TYPE_CHECKING:
    import httpx

    from mp_crm.records.models import ObjectDefinition
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
SCALAR_TOTAL = Decimal("6.00")
CHANGED_TOTAL = Decimal("12.00")


@pytest.mark.parametrize("method", ["get", "list"])
def test_requested_virtual_skips_unrelated_failure_but_reads_dependencies(
    method: str,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.bootstrap()
        document = scalar_document()
        fields = cast("dict[str, object]", document["fields"])
        for key, expression in {
            "base": "quantity * 2",
            "wanted": "base + 1",
            "broken": "quantity / 2",
        }.items():
            fields[key] = {
                "type": "integer",
                "storage": "virtual",
                "formula": {"enabled": True, "expression": expression},
            }
        await apply_test_definitions(harness, [document])
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        row = await writer.create("CalcScalar", {"name": "Fixture", "quantity": 2})
        registry = await harness.container.get(Registry)
        async with harness.database.engine.begin() as connection:
            definition = await registry.get(connection, "CalcScalar")
            table = record_table(definition)
            await connection.execute(
                update(table).where(table.c.record_id == row.id).values(quantity=3)
            )
        projection = RecordProjection(
            definition.id, frozenset({definition.field("wanted").id})
        )
        result = (
            await reader.get("CalcScalar", row.id, projection=projection)
            if method == "get"
            else (await reader.list("CalcScalar", 10, 0, projection=projection))[0]
        )
        assert result.values["wanted"] == 3 * 2 + 1
        assert result.values["broken"] is None
        with pytest.raises(CalculationError):
            await reader.get("CalcScalar", row.id)

    run_identity_scenario(scenario)


@pytest.mark.parametrize("method", ["get", "list"])
def test_reader_roots_keep_canonical_payload_and_budget(method: str) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        reader, _, row = await setup_scalar(harness)
        runtime = await harness.container.get(ICalculationRuntime)
        repository = await harness.container.get(RecordRepository)
        registry = await harness.container.get(Registry)
        uow = await harness.container.get(IUnitOfWork)

        async def operation() -> None:
            definition = await registry.get(repository.session, row.object_key)
            raw = await repository.get(definition, row.id, projection=None)
            assert raw is not None
            canonical = CalculationProbe(harness)
            [expected] = await canonical.run(
                f"rawRoots/canonical/{method}", lambda: runtime.read((raw,))
            )
            producer = CalculationProbe(harness)
            shown = await producer.run(
                f"rawRoots/reader/{method}",
                lambda: (
                    reader.get(row.object_key, row.id)
                    if method == "get"
                    else reader.list(
                        row.object_key,
                        50,
                        0,
                        selection=RecordSelection(record_ids=(row.id,)),
                    )
                ),
            )
            actual = shown if isinstance(shown, RecordResult) else shown[0]
            assert record_payload(actual) == record_payload(expected)
            assert actual.values["total"] == SCALAR_TOTAL
            assert canonical.batches == [(reference(raw),)]
            assert producer.batches == []
            assert not producer.record_calls
            assert producer.phase_sql["virtualRead"] == 1
            assert (
                sum("mp_calculation_pending" in sql for sql in producer.statements) == 1
            )
            assert producer.budget_spent == canonical.budget_spent
            encoded = json.dumps(record_payload(actual), sort_keys=True).encode()
            print(  # noqa: T201 - same-fixture wire equivalence evidence
                json.dumps(
                    {
                        "case": f"rawRoots/payload/{method}",
                        "wireHash": hashlib.sha256(encoded).hexdigest(),
                        "canonicalEqualsReader": True,
                    }
                )
            )

        await uow.execute(operation, read=True)

    run_identity_scenario(scenario)


@pytest.mark.parametrize("reverse", [False, True])
def test_preview_roots_are_deduplicated_without_canonical_reread(
    *, reverse: bool
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        definitions = documents()
        fields = cast("dict[str, object]", definitions[0]["fields"])
        fields["virtual"] = {
            "type": "integer",
            "storage": "virtual",
            "formula": {"enabled": True, "expression": "1"},
        }
        await apply_test_definitions(harness, definitions)
        writer = await harness.container.get(RecordWriter)
        anchors = [
            await writer.create("BatchAnchor", {"name": name}) for name in ("A", "B")
        ]
        targets = [
            await writer.create("BatchTarget", {"name": name}) for name in ("X", "Y")
        ]
        await seed_edges(
            harness,
            "BatchAnchor",
            "targets",
            tuple(
                (reference(anchor), reference(target))
                for anchor in anchors
                for target in targets
            ),
        )
        runtime = await harness.container.get(ICalculationRuntime)
        reader = await harness.container.get(RecordReader)
        uow = await harness.container.get(IUnitOfWork)

        async def operation() -> None:
            catalogue = await runtime.catalogue()
            relation = catalogue.relations.get("BatchAnchor", "targets")
            source_rows = targets if reverse else anchors
            destination = "BatchAnchor" if reverse else "BatchTarget"
            probe = CalculationProbe(harness)
            pages = await probe.run(
                f"rawRoots/previews/{reverse}",
                lambda: reader.related_previews(
                    destination,
                    RelatedToBatch(
                        relation, tuple(map(reference, source_rows)), reverse=reverse
                    ),
                ),
            )
            assert not probe.batches
            assert not probe.record_calls
            assert probe.phase_sql["virtualRead"] == 1
            assert sum("mp_calculation_pending" in sql for sql in probe.statements) == 1
            unique = {
                shown.id: shown for page in pages.values() for shown in page.items
            }
            canonical = CalculationProbe(harness)
            expected = await canonical.run(
                f"rawRoots/previews/canonical/{reverse}",
                lambda: runtime.read(tuple(unique.values())),
            )
            assert len(canonical.batches) == 1
            assert len(canonical.batches[0]) == len(unique)
            assert probe.budget_spent == canonical.budget_spent
            for shown in expected:
                assert record_payload(shown) == record_payload(unique[shown.id])
            assert all(page.total == len(unique) for page in pages.values())

        await uow.execute(operation, read=True)

    run_identity_scenario(scenario)


def test_forged_complete_values_do_not_establish_raw_provenance() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        _, _, row = await setup_scalar(harness)
        runtime = await harness.container.get(ICalculationRuntime)
        uow = await harness.container.get(IUnitOfWork)
        forged = replace(
            row,
            values={
                "name": "Forged",
                "quantity": 999,
                "price": Decimal(999),
                "total": Decimal(999),
            },
        )

        async def operation() -> None:
            await runtime.catalogue()
            probe = CalculationProbe(harness)
            [shown] = await probe.run(
                "rawRoots/forgedComplete", lambda: runtime.read((forged,))
            )
            assert shown.values["total"] == SCALAR_TOTAL
            assert probe.batches == [(reference(row),)]
            assert len(probe.statements) == len(probe.batches) + 1
            assert sum("mp_calculation_pending" in sql for sql in probe.statements) == 1

        await uow.execute(operation, read=True)

    run_identity_scenario(scenario)


def test_virtual_output_uses_hidden_input_without_exposing_it() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        _, _, row = await setup_scalar(harness)
        await permission_rules(
            harness,
            case,
            Permission("CalcScalar", "read", "all"),
            Permission("CalcScalar", "read", "denied", "price"),
        )
        await assign_test_role(harness, case)
        shown = await client.get(
            f"/api/records/CalcScalar/{row.id}", headers=case.member_headers
        )
        assert shown.status_code == HTTPStatus.OK, shown.text
        assert "price" not in shown.json()["values"]
        assert Decimal(shown.json()["values"]["total"]) == SCALAR_TOTAL
        listed = await client.post(
            "/api/records/CalcScalar/query", headers=case.member_headers, json={}
        )
        assert listed.status_code == HTTPStatus.OK, listed.text
        [item] = listed.json()["items"]
        assert "price" not in item["values"]
        assert Decimal(item["values"]["total"]) == SCALAR_TOTAL

    run_http_scenario(scenario)


def test_root_prefetch_stays_bounded_across_independent_results() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        _, definition, row = await setup_scalar(harness)
        extra_ids = tuple(uuid4() for _ in range(MAX_RECORDS))
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                identity_table.insert(),
                [
                    {
                        "id": record_id,
                        "object_id": definition.id,
                        "version": 1,
                        "created_at": row.created_at,
                        "updated_at": row.updated_at,
                    }
                    for record_id in extra_ids
                ],
            )
            await connection.execute(
                record_table(definition).insert(),
                [
                    {
                        "record_id": record_id,
                        "name": "Bounded",
                        "quantity": 2,
                        "price": Decimal(3),
                    }
                    for record_id in extra_ids
                ],
            )
        runtime = await harness.container.get(ICalculationRuntime)
        repository = await harness.container.get(RecordRepository)
        uow = await harness.container.get(IUnitOfWork)

        async def operation() -> None:
            applied = (await runtime.catalogue()).objects[row.object_key]
            roots = await repository.list(applied, MAX_RECORDS + 1, 0, projection=None)
            canonical, trusted = CalculationProbe(harness), CalculationProbe(harness)
            expected = await canonical.run(
                "rawRoots/limit/canonical", lambda: runtime.read(roots)
            )
            actual = await trusted.run(
                "rawRoots/limit/trusted",
                lambda: runtime.read(roots, raw_definition=applied),
            )
            assert len(actual) == MAX_RECORDS + 1
            assert actual == expected
            assert [len(batch) for batch in canonical.batches] == [MAX_RECORDS, 1]
            assert trusted.batches == [(reference(roots[-1]),)]
            assert canonical.record_calls == trusted.record_calls
            assert trusted.budget_spent == canonical.budget_spent

        await uow.execute(operation, read=True)

    run_identity_scenario(scenario)


@pytest.mark.parametrize(
    "mismatch", ["old_transaction", "copied_definition", "row_object"]
)
def test_raw_definition_must_be_current_and_match_rows(mismatch: str) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        _, previous, row = await setup_scalar(harness)
        runtime = await harness.container.get(ICalculationRuntime)
        uow = await harness.container.get(IUnitOfWork)

        async def operation() -> None:
            definition = (await runtime.catalogue()).objects[row.object_key]
            supplied: ObjectDefinition = definition
            supplied_row = row
            if mismatch == "old_transaction":
                supplied = previous
            elif mismatch == "copied_definition":
                supplied = replace(definition, id=uuid4())
            else:
                supplied_row = replace(row, object_key="User")
            with pytest.raises(CalculationError, match="current applied definition"):
                await runtime.read((supplied_row,), raw_definition=supplied)

        await uow.execute(operation, read=True)

    run_identity_scenario(scenario)


@pytest.mark.parametrize("rollback", [False, True])
def test_reader_root_evaluations_do_not_survive_mutation_or_rollback(
    *, rollback: bool
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        reader, _, row = await setup_scalar(harness)
        writer = await harness.container.get(RecordWriter)
        uow = await harness.container.get(IUnitOfWork)

        async def operation() -> None:
            first = await reader.get(row.object_key, row.id)
            assert first.values["total"] == SCALAR_TOTAL
            changed = await writer.update(
                row.object_key, row.id, first.version, {"quantity": 4}
            )
            second = await reader.get(row.object_key, row.id)
            assert second.values["total"] == CHANGED_TOTAL
            assert second.version == changed.version
            if rollback:
                message = "Rollback raw root mutation"
                raise CalculationError(message)

        if rollback:
            with pytest.raises(CalculationError, match="Rollback raw root mutation"):
                await uow.execute(operation)
        else:
            await uow.execute(operation)
        current = await reader.get(row.object_key, row.id)
        assert current.values["total"] == (SCALAR_TOTAL if rollback else CHANGED_TOTAL)
        assert current.version == row.version + (0 if rollback else 1)

    run_identity_scenario(scenario)


def test_virtual_dependency_uses_canonical_materialized_output() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        document = scalar_document({"enabled": True, "expression": "quantity * price"})
        fields = cast("dict[str, object]", document["fields"])
        fields["virtualTotal"] = {
            "type": "decimal",
            "storage": "virtual",
            "formula": {"enabled": True, "expression": "total + 1"},
        }
        fields["caption"] = {
            "type": "short_text",
            "formula": {"enabled": True, "expression": "upper(name)"},
        }
        fields["virtualCaption"] = {
            "type": "short_text",
            "storage": "virtual",
            "formula": {"enabled": True, "expression": "upper(caption)"},
        }
        document["titleField"] = "caption"
        reader, definition, row = await setup_scalar(harness, document=document)
        async with harness.database.engine.begin() as connection:
            table = record_table(definition)
            await connection.execute(
                update(table)
                .where(table.c.record_id == row.id)
                .values(total=Decimal(99), caption="Stale")
            )
        runtime = await harness.container.get(ICalculationRuntime)
        repository = await harness.container.get(RecordRepository)
        uow = await harness.container.get(IUnitOfWork)

        async def operation() -> None:
            applied = (await runtime.catalogue()).objects[row.object_key]
            raw = await repository.get(applied, row.id, projection=None)
            assert raw is not None
            [expected] = await runtime.read((raw,))
            actual = await reader.get(row.object_key, row.id)
            assert actual.values["virtualTotal"] == Decimal(99) + 1
            assert actual.values["virtualCaption"] == "STALE"
            assert record_payload(actual) == record_payload(expected)

        await uow.execute(operation, read=True)

    run_identity_scenario(scenario)


def test_seeded_roots_keep_logical_limits_and_copy_mutable_values() -> None:
    catalogue = CalculationCatalogue([parse_definition(scalar_document())])
    now = datetime.now(UTC)
    rows = tuple(
        RecordResult(
            "CalcScalar",
            uuid4(),
            1,
            now,
            now,
            None,
            {"quantity": index, "nested": {"key": index}},
        )
        for index in range(MAX_RECORDS + 1)
    )
    references = tuple(map(reference, rows))
    source = MemorySource(dict(zip(references, rows, strict=True)), {})
    budget = Budget()
    original = budget.remaining

    async def operation() -> None:
        engine = CalculationEngine(
            catalogue, source, budget, raw_roots=(rows[0], *rows)
        )
        assert budget.remaining == original
        rows[0].values["quantity"] = -1
        nested = rows[0].values["nested"]
        assert isinstance(nested, dict)
        nested["key"] = -1
        first = await engine.record(references[0])
        assert first is not None
        assert first.values["quantity"] == 0
        assert first.values["nested"] == {"key": 0}
        for item in references[2:]:
            assert await engine.record(item) is not None
        assert source.record_calls == [references[-1]]
        assert budget.remaining == original - MAX_RECORDS
        with pytest.raises(CalculationLimitError, match="1000 related records"):
            await engine.record(references[1])
        assert budget.remaining == original - MAX_RECORDS

    asyncio.run(operation())


def test_seeded_roots_preserve_budget_failure_before_visit() -> None:
    catalogue = CalculationCatalogue([parse_definition(scalar_document())])
    now = datetime.now(UTC)
    rows = tuple(
        RecordResult("CalcScalar", uuid4(), 1, now, now, None, {}) for _ in range(2)
    )
    source = MemorySource({}, {})
    budget = Budget(remaining=1)

    async def operation() -> None:
        engine = CalculationEngine(catalogue, source, budget, raw_roots=rows)
        assert await engine.record(reference(rows[0])) is not None
        with pytest.raises(CalculationLimitError, match="budget exhausted"):
            await engine.record(reference(rows[1]))
        assert not source.record_calls
        assert not source.batches

    asyncio.run(operation())
