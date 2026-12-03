"""Bounded calculation record components under a stable membership fence."""

from __future__ import annotations

from dataclasses import replace
from typing import TYPE_CHECKING

from mp_crm.calculations.engine import FRONTIER_BATCH, MAX_RECORDS
from mp_crm.calculations.interpreter import Budget
from mp_crm.orm.calculations.data_source import CalculationDataSource

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from mp_crm.calculations.catalogue import CalculationCatalogue
    from mp_crm.calculations.paths import PathStep
    from mp_crm.records.registry import Registry
    from mp_crm.relations.models import RecordReference


def dependency_steps(catalogue: CalculationCatalogue) -> tuple[PathStep, ...]:
    """Both directions of actual calculation paths, including self relations."""
    steps: dict[tuple[str, str, str, bool], PathStep] = {}
    for node in catalogue.nodes.values():
        paths = [path for _, path in (*node.paths, *node.filter_paths)]
        if node.path is not None:
            paths.append(node.path)
        for path in paths:
            for step in path.steps:
                for direction in (
                    step,
                    replace(
                        step,
                        object_key=step.target_key,
                        target_key=step.object_key,
                        reverse=not step.reverse,
                    ),
                ):
                    address = (
                        str(direction.relation.id),
                        direction.object_key,
                        direction.target_key,
                        direction.reverse,
                    )
                    steps[address] = direction
    return tuple(steps[key] for key in sorted(steps))


async def record_component(
    session: AsyncSession,
    catalogue: CalculationCatalogue,
    registry: Registry,
    root: RecordReference,
) -> frozenset[RecordReference] | None:
    """Discover a stable connected target set, or select the coarse fallback.

    Traversal reads only identities/membership. Scalar writes may run during
    discovery, because their values cannot alter this graph. Structural writes
    hold the exclusive membership fence until commit. The separate plan budget
    never consumes or increases the canonical evaluation/invalidation budget.
    """
    source = CalculationDataSource(session, catalogue, registry=registry)
    steps = dependency_steps(catalogue)
    records = {root}
    frontier = {root}
    budget = Budget()
    while frontier:
        found: set[RecordReference] = set()
        for step in steps:
            anchors = tuple(
                sorted(row for row in frontier if row.object_key == step.object_key)
            )
            if not anchors:
                continue
            if budget.remaining < len(anchors):
                return None
            budget.spend(len(anchors))
            for offset in range(0, len(anchors), FRONTIER_BATCH):
                batch = anchors[offset : offset + FRONTIER_BATCH]
                for related in (
                    await source.related_many(batch, step, include_archived=True)
                ).values():
                    found.update(related)
                    if len(records | found) > MAX_RECORDS:
                        return None
                    if budget.remaining < len(related):
                        return None
                    budget.spend(len(related))
        frontier = found - records
        records.update(frontier)
    return frozenset(records)
