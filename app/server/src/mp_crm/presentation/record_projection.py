"""Hydrate selected IDs through the existing reader and computation ACL."""

from dataclasses import replace
from typing import TYPE_CHECKING
from uuid import UUID

from mp_crm.core.access.calculation_visibility import CalculationVisibility
from mp_crm.records.field_catalogue import ENVELOPE_KEYS
from mp_crm.records.filters import iter_filters, parse_filters
from mp_crm.records.projection import RecordProjection
from mp_crm.records.reader import RecordReader

if TYPE_CHECKING:
    from mp_crm.core.access.decision import RecordDecision
    from mp_crm.presentation.coloring import ColoringSpec
    from mp_crm.records.models import RecordResult


def display_fields(
    decision: RecordDecision,
    fields: tuple[str | None, ...],
    coloring: ColoringSpec | None,
) -> frozenset[str]:
    """Display/clock demand; SQL-only conditions still use identity matching."""
    demanded = {key for key in fields if key is not None}
    demanded.add(decision.definition.title_field)
    return coloring_fields(decision, coloring) | frozenset(
        key for key in demanded if decision.field_readable(key)
    )


def coloring_fields(
    decision: RecordDecision, coloring: ColoringSpec | None
) -> frozenset[str]:
    demanded: set[str] = set()
    if coloring is not None:
        if coloring.field:
            demanded.add(coloring.field)
        for rule in coloring.rules:
            demanded.update(
                item.field
                for item in iter_filters(
                    parse_filters(rule.filters, decision.definition)
                )
            )
    return frozenset(key for key in demanded if decision.field_readable(key))


class PresentationRecords:
    def __init__(self, reader: RecordReader, visibility: CalculationVisibility) -> None:
        self._reader = reader
        self._visibility = visibility

    async def read(
        self,
        decision: RecordDecision,
        ids: tuple[UUID, ...],
        *,
        fields: frozenset[str] | None = None,
    ) -> tuple[RecordResult, ...]:
        if not ids:
            return ()
        by_id: dict[UUID, RecordResult] = {}
        projection = decision.read_projection()
        if fields is not None:
            projection = RecordProjection(
                decision.definition.id,
                projection.field_ids
                & frozenset(
                    field.id
                    for field in decision.definition.fields
                    if field.key in fields
                ),
            )
        batch_size = 100
        for offset in range(0, len(ids), batch_size):
            batch = ids[offset : offset + batch_size]
            selection = replace(decision.selection("read"), record_ids=batch)
            rows = await self._reader.list(
                decision.definition.key,
                len(batch),
                0,
                selection=selection,
                projection=projection,
            )
            for row in rows:
                public = await self._visibility.project(decision, row)
                by_id[row.id] = (
                    public
                    if fields is None
                    else replace(
                        public,
                        values={
                            key: value
                            for key, value in public.values.items()
                            if key in fields
                        },
                        hidden_envelope_fields=tuple(
                            key
                            for key in ENVELOPE_KEYS
                            if key not in fields or key in public.hidden_envelope_fields
                        ),
                        pending_calculations=tuple(
                            key for key in public.pending_calculations if key in fields
                        ),
                    )
                )
        return tuple(by_id[key] for key in ids if key in by_id)
