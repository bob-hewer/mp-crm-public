"""Frontier reads batch independent parents without changing logical visits."""

import asyncio
from datetime import UTC, datetime
from math import ceil
from typing import cast
from uuid import uuid4

import pytest

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.calculations.engine import FRONTIER_BATCH, MAX_RECORDS, CalculationEngine
from mp_crm.calculations.paths import PathStep, resolve_path
from mp_crm.records.definitions import parse_definition
from mp_crm.records.models import RecordResult
from mp_crm.relations.models import RecordReference
from tests.test_calculations_metadata import MemorySource, relation_documents


class BatchSource(MemorySource):
    def __init__(self) -> None:
        super().__init__({}, {})
        self.edge_batches: list[tuple[RecordReference, ...]] = []

    async def related_many(
        self, references: tuple[RecordReference, ...], step: PathStep
    ) -> dict[RecordReference, tuple[RecordReference, ...]]:
        self.edge_batches.append(references)
        return await super().related_many(references, step)


@pytest.mark.parametrize(("parents", "children"), [(1, 1000), (100, 10), (1000, 1)])
def test_frontier_preserves_targets_witnesses_and_budget(
    parents: int, children: int
) -> None:
    catalogue = CalculationCatalogue(
        [parse_definition(doc) for doc in relation_documents()]
    )
    path = resolve_path(
        catalogue.objects, catalogue.relations, "CalcProject", "items.name"
    )
    source = BatchSource()
    now = datetime.now(UTC)
    roots: list[RecordResult] = []
    expected: list[tuple[RecordReference, tuple[RecordReference, ...]]] = []
    for _ in range(parents):
        root = RecordReference("CalcProject", uuid4())
        roots.append(
            RecordResult(root.object_key, root.record_id, 1, now, now, None, {})
        )
        targets = tuple(RecordReference("CalcItem", uuid4()) for _ in range(children))
        source.edges[root, "items"] = targets
        for target in targets:
            source.records[target] = RecordResult(
                target.object_key,
                target.record_id,
                1,
                now,
                now,
                None,
                {"name": "value"},
            )
        expected.append((root, targets))

    async def scenario() -> None:
        engine = CalculationEngine(catalogue, source, raw_roots=roots)
        for root, targets in expected:
            actual, witnesses = await engine.targets(root, path)
            assert set(actual) == set(targets)
            assert {item.reference for item in witnesses} == {root, *targets}
        # Memory remains bounded even when every parent has its own membership.
        assert cast("int", vars(engine)["_related_size"]) <= MAX_RECORDS
        assert all(len(batch) <= FRONTIER_BATCH for batch in source.edge_batches)
        assert len(source.edge_batches) == 1 + ceil((parents - 1) / FRONTIER_BATCH)
        assert len(source.batches) < parents or parents == 1

    asyncio.run(scenario())
