"""Follow bounded reverse field dependencies inside the source transaction."""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass
from typing import TYPE_CHECKING

from mp_crm.calculations.engine import MAX_RECORDS
from mp_crm.calculations.errors import CalculationLimitError

if TYPE_CHECKING:
    from collections.abc import Mapping

    from mp_crm.calculations.catalogue import CalculationCatalogue
    from mp_crm.calculations.interpreter import Budget
    from mp_crm.calculations.paths import PathStep
    from mp_crm.orm.calculations.data_source import CalculationDataSource
    from mp_crm.relations.models import RecordReference

type _RouteKey = tuple[tuple[str, str, str, bool, bool, str, str], ...]


def affected_outputs(
    catalogue: CalculationCatalogue,
    sources: frozenset[RecordReference],
    changed_fields: Mapping[RecordReference, frozenset[str]] | None,
) -> frozenset[tuple[str, str]]:
    """Metadata-only closure when a record-level fan-out exceeds the sync budget."""
    if changed_fields is None:
        objects = catalogue.affected(frozenset(item.object_key for item in sources))
        return frozenset(
            address for address in catalogue.nodes if address[0] in objects
        )
    pending = deque(
        (reference.object_key, field)
        for reference in sources
        for field in changed_fields.get(reference, ())
    )
    found: set[tuple[str, str]] = set()
    while pending:
        for dependent in catalogue.dependents(*pending.popleft()):
            if dependent.output not in found:
                found.add(dependent.output)
                pending.append(dependent.output)
                if not catalogue.field(*dependent.output).virtual:
                    pending.append((dependent.output[0], "updatedAt"))
    return frozenset(found)


async def invalidated_records(
    source: CalculationDataSource,
    catalogue: CalculationCatalogue,
    changed: frozenset[RecordReference],
    budget: Budget,
    *,
    changed_fields: Mapping[RecordReference, frozenset[str]] | None = None,
) -> dict[RecordReference, frozenset[str] | None]:
    walk = _InvalidationWalk(source, catalogue, budget, set(changed), {}, {})
    # Even an irrelevant precise scope must keep the existing source-record bound.
    # An empty calculation catalogue historically performs no invalidation work.
    if catalogue.nodes:
        walk.check_limit()
    unknown = frozenset(
        reference
        for reference in changed
        if changed_fields is None or reference not in changed_fields
    )
    await walk.conservative(unknown)
    if changed_fields is not None:
        await walk.precise(
            {key: changed_fields[key] for key in changed if key in changed_fields}
        )
    return {
        key: None if fields is None else frozenset(fields)
        for key, fields in walk.affected.items()
    }


@dataclass(slots=True)
class _InvalidationWalk:
    source: CalculationDataSource
    catalogue: CalculationCatalogue
    budget: Budget
    records: set[RecordReference]
    affected: dict[RecordReference, set[str] | None]
    _ancestors: dict[tuple[RecordReference, _RouteKey], tuple[RecordReference, ...]]

    async def ancestors(
        self, reference: RecordReference, steps: tuple[PathStep, ...]
    ) -> tuple[RecordReference, ...]:
        route = tuple(
            (
                step.object_key,
                step.field_key,
                step.target_key,
                step.reverse,
                step.many,
                step.relation.source.key,
                step.relation.spec.key,
            )
            for step in steps
        )
        key = (reference, route)
        if key not in self._ancestors:
            self._ancestors[key] = await self.source.ancestors(
                reference, steps, self.budget
            )
        return self._ancestors[key]

    async def conservative(self, changed: frozenset[RecordReference]) -> None:
        known = set(changed)
        pending = deque(sorted(changed))
        while pending:
            reference = pending.popleft()
            for node in self.catalogue.nodes.values():
                self.budget.spend()
                roots: set[RecordReference] = (
                    {reference} if node.object_key == reference.object_key else set()
                )
                routes = [path.steps for _, path in node.paths]
                if node.path is not None:
                    routes.append(node.path.steps)
                    routes.extend(
                        node.path.steps + path.steps for _, path in node.filter_paths
                    )
                for route in routes:
                    for index, step in enumerate(route):
                        if step.target_key == reference.object_key:
                            roots.update(
                                await self.ancestors(reference, route[: index + 1])
                            )
                for root in roots:
                    self.affected[root] = None
                self.records.update(roots)
                for root in sorted(roots - known):
                    known.add(root)
                    pending.append(root)
                self.check_limit()

    async def precise(
        self, changed_fields: Mapping[RecordReference, frozenset[str]]
    ) -> None:
        seen = {
            (reference, key)
            for reference, fields in changed_fields.items()
            for key in fields
        }
        pending = deque(sorted(seen))
        while pending:
            reference, key = pending.popleft()
            for dependent in self.catalogue.dependents(reference.object_key, key):
                self.budget.spend()
                roots = (
                    await self.ancestors(reference, dependent.steps)
                    if dependent.steps
                    else (reference,)
                )
                for root in sorted(roots):
                    self.records.add(root)
                    self.check_limit()
                    if root in self.affected and self.affected[root] is None:
                        continue
                    fields = self.affected.setdefault(root, set())
                    if fields is not None:
                        fields.add(dependent.output[1])
                    output = (root, dependent.output[1])
                    if output not in seen:
                        seen.add(output)
                        pending.append(output)
                    if not self.catalogue.field(*dependent.output).virtual:
                        audit = (root, "updatedAt")
                        if audit not in seen:
                            seen.add(audit)
                            pending.append(audit)

    def check_limit(self) -> None:
        if len(self.records) > MAX_RECORDS or len(self.affected) > MAX_RECORDS:
            message = "Calculation invalidation exceeds 1000 records"
            raise CalculationLimitError(message)
