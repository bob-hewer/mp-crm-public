"""Bounded field closure, exact routes and conservative fallback contracts."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING, cast
from unittest.mock import patch
from uuid import uuid4

import pytest

from mp_crm.calculations.catalogue import CalculationCatalogue, CalculationDependent
from mp_crm.calculations.engine import MAX_RECORDS
from mp_crm.calculations.errors import CalculationLimitError
from mp_crm.calculations.interpreter import Budget
from mp_crm.orm.calculations.data_source import CalculationDataSource
from mp_crm.orm.calculations.invalidation import invalidated_records
from mp_crm.records.definitions import parse_definition
from mp_crm.relations.models import RecordReference
from tests.test_calculation_invalidation_postgres import scalar_with_independent_outputs
from tests.test_calculations_metadata import relation_documents

if TYPE_CHECKING:
    from collections.abc import Mapping

    from mp_crm.calculations.paths import PathStep


class AncestorSource(CalculationDataSource):
    def __init__(self) -> None:
        self.routes: dict[
            tuple[RecordReference, tuple[str, ...]], tuple[RecordReference, ...]
        ] = {}
        self.calls = 0

    async def ancestors(
        self,
        reference: RecordReference,
        steps: tuple[PathStep, ...],
        budget: Budget,
    ) -> tuple[RecordReference, ...]:
        self.calls += 1
        budget.spend()
        return self.routes.get((reference, tuple(step.field_key for step in steps)), ())


def scalar_catalogue() -> CalculationCatalogue:
    return CalculationCatalogue([parse_definition(scalar_with_independent_outputs())])


@pytest.mark.parametrize("key", ["name", "quantity", "price"])
def test_precise_native_field_closure_excludes_independent_outputs(key: str) -> None:
    async def scenario() -> None:
        source = AncestorSource()
        reference = RecordReference("CalcScalar", uuid4())
        result = await invalidated_records(
            source,
            scalar_catalogue(),
            frozenset({reference}),
            Budget(0) if key == "name" else Budget(),
            changed_fields={reference: frozenset({key})},
        )
        assert result == (
            {}
            if key == "name"
            else {
                reference: frozenset(
                    {"total", "virtualTotal"}
                    | ({"doublePrice"} if key == "price" else set())
                )
            }
        )
        assert source.calls == 0

    asyncio.run(scenario())


@pytest.mark.parametrize("scope", ["unknown", "missing", "empty"])
def test_unknown_and_missing_scope_remain_conservative_empty_is_precise(
    scope: str,
) -> None:
    async def scenario() -> None:
        reference = RecordReference("CalcScalar", uuid4())
        fields: Mapping[RecordReference, frozenset[str]] | None = (
            None if scope == "unknown" else {}
        )
        if scope == "empty":
            fields = {reference: frozenset()}
        budget = Budget(0) if scope == "empty" else Budget()
        result = await invalidated_records(
            AncestorSource(),
            scalar_catalogue(),
            frozenset({reference}),
            budget,
            changed_fields=fields,
        )
        assert result == ({} if scope == "empty" else {reference: None})
        if scope == "empty":
            assert budget.remaining == 0

    asyncio.run(scenario())


def test_shared_related_route_resolves_once_and_cache_is_per_operation() -> None:
    async def scenario() -> None:
        source = AncestorSource()
        child = RecordReference("CalcItem", uuid4())
        parent = RecordReference("CalcProject", uuid4())
        source.routes[(child, ("items",))] = (parent,)
        catalogue = CalculationCatalogue(
            [parse_definition(item) for item in relation_documents()]
        )
        for count in (1, 2):
            result = await invalidated_records(
                source,
                catalogue,
                frozenset({child}),
                Budget(),
                changed_fields={child: frozenset({"amount"})},
            )
            assert result == {parent: frozenset({"total", "paidTotal"})}
            assert source.calls == count

    asyncio.run(scenario())


def test_unknown_source_dominates_partial_scope_in_shared_closure() -> None:
    async def scenario() -> None:
        source = AncestorSource()
        child = RecordReference("CalcItem", uuid4())
        parent = RecordReference("CalcProject", uuid4())
        source.routes[(child, ("items",))] = (parent,)
        source.routes[(parent, ("project",))] = (child,)
        result = await invalidated_records(
            source,
            CalculationCatalogue(
                [parse_definition(item) for item in relation_documents()]
            ),
            frozenset({child, parent}),
            Budget(),
            changed_fields={parent: frozenset({"name"})},
        )
        assert result == {parent: None, child: None}
        assert source.calls == len(source.routes)

    asyncio.run(scenario())


@pytest.mark.parametrize("root_count", [MAX_RECORDS - 1, MAX_RECORDS])
def test_precise_reverse_fanout_keeps_existing_record_bound(root_count: int) -> None:
    async def scenario() -> None:
        source = AncestorSource()
        child = RecordReference("CalcItem", uuid4())
        roots = tuple(
            RecordReference("CalcProject", uuid4()) for _ in range(root_count)
        )
        source.routes[(child, ("items",))] = roots
        catalogue = CalculationCatalogue(
            [parse_definition(item) for item in relation_documents()]
        )

        async def resolve() -> dict[RecordReference, frozenset[str] | None]:
            return await invalidated_records(
                source,
                catalogue,
                frozenset({child}),
                Budget(),
                changed_fields={child: frozenset({"amount"})},
            )

        if root_count == MAX_RECORDS:
            with pytest.raises(CalculationLimitError, match="1000 records"):
                await resolve()
        else:
            result = await resolve()
            assert len(result) == root_count
            assert all(fields == {"total", "paidTotal"} for fields in result.values())
        assert source.calls == 1

    asyncio.run(scenario())


def test_precise_dependency_work_still_spends_budget() -> None:
    async def scenario() -> None:
        source = AncestorSource()
        child = RecordReference("CalcItem", uuid4())
        with pytest.raises(CalculationLimitError, match="work budget"):
            await invalidated_records(
                source,
                CalculationCatalogue(
                    [parse_definition(item) for item in relation_documents()]
                ),
                frozenset({child}),
                Budget(0),
                changed_fields={child: frozenset({"amount"})},
            )
        assert source.calls == 0

    asyncio.run(scenario())


@pytest.mark.parametrize("scope", [frozenset[str](), frozenset({"name"})])
def test_initial_source_bound_also_applies_to_empty_and_irrelevant_scope(
    scope: frozenset[str],
) -> None:
    async def scenario() -> None:
        sources = frozenset(
            RecordReference("CalcScalar", uuid4()) for _ in range(MAX_RECORDS + 1)
        )
        with pytest.raises(CalculationLimitError, match="1000 records"):
            await invalidated_records(
                AncestorSource(),
                scalar_catalogue(),
                sources,
                Budget(),
                changed_fields=dict.fromkeys(sources, scope),
            )

    asyncio.run(scenario())


def test_empty_calculation_catalogue_retains_no_work_behavior() -> None:
    async def scenario() -> None:
        sources = frozenset(
            RecordReference("CalcScalar", uuid4()) for _ in range(MAX_RECORDS + 1)
        )
        catalogue = CalculationCatalogue([])
        result = await invalidated_records(
            AncestorSource(), catalogue, sources, Budget(0)
        )
        assert result == {}

    asyncio.run(scenario())


def test_shared_input_index_does_not_compare_all_independent_outputs() -> None:
    document = scalar_with_independent_outputs()
    fields = cast("dict[str, object]", document["fields"])
    fields.clear()
    fields.update({"name": {"type": "short_text"}, "quantity": {"type": "integer"}})
    output_count = 128
    for index in range(output_count):
        fields[f"result{index}"] = {
            "type": "integer",
            "formula": {"enabled": True, "expression": "quantity * 2"},
        }
    original_equal = CalculationDependent.__eq__
    comparisons = 0

    def compare(value: CalculationDependent, other: object) -> bool:
        nonlocal comparisons
        comparisons += 1
        return original_equal(value, other)

    with patch.object(CalculationDependent, "__eq__", compare):
        catalogue = CalculationCatalogue([parse_definition(document)])
    assert len(catalogue.dependents("CalcScalar", "quantity")) == output_count
    assert comparisons <= output_count
