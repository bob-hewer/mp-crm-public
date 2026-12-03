"""Project authorized color conditions for exact client-side clock transitions."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import TYPE_CHECKING
from uuid import UUID

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.records.codec import encode
from mp_crm.records.filters import (
    DynamicFilter,
    FilterGroup,
    FilterNode,
    iter_filters,
    parse_filters,
)
from mp_crm.records.query import RecordQueryPlan

if TYPE_CHECKING:
    from collections.abc import Sequence

    from mp_crm.core.access.decision import RecordDecision
    from mp_crm.presentation.coloring import ColoringSpec
    from mp_crm.records.models import RecordResult
    from mp_crm.records.reader import RecordReader


def contains_clock(filters: Sequence[FilterNode]) -> bool:
    return any(
        isinstance(item, DynamicFilter)
        and item.operand.context in {"current_date", "current_datetime", "current_year"}
        for item in iter_filters(filters)
    )


async def live_color_rules(
    reader: RecordReader,
    decision: RecordDecision,
    spec: ColoringSpec | None,
    rows: Sequence[RecordResult],
    memo: dict[str, set[UUID]] | None = None,
) -> dict[UUID, list[dict[str, object]]]:
    if spec is None or not spec.rules or not rows:
        return {}
    parsed_rules = [
        (rule, parse_filters(rule.filters, decision.definition)) for rule in spec.rules
    ]
    if not any(
        contains_clock(filters)
        or any(
            isinstance(item, DynamicFilter)
            and any("." in path for path in item.operand.paths)
            for item in iter_filters(filters)
        )
        for _, filters in parsed_rules
    ):
        return {}
    result: dict[UUID, list[dict[str, object]]] = {row.id: [] for row in rows}
    projector = ColorProjector(reader, decision, rows, memo if memo is not None else {})
    for rule, parsed in parsed_rules:
        try:
            decision.validate_query(parsed, None)
        except AccessDeniedError:
            continue
        dependencies = sorted(
            {
                scope.definition.key
                for scope in decision.query_selection(parsed).dynamic_values
                if scope.relation_scope is not None
            }
        )
        conditions = await projector.project(rule.filters, parsed)
        for row in rows:
            result[row.id].append(
                {
                    "color": rule.color,
                    "dependencies": dependencies,
                    "condition": {"logic": "and", "conditions": conditions[row.id]},
                }
            )
    return result


@dataclass
class ColorProjector:
    reader: RecordReader
    decision: RecordDecision
    rows: Sequence[RecordResult]
    memo: dict[str, set[UUID]] = field(default_factory=lambda: dict[str, set[UUID]]())

    async def project(
        self, raw: Sequence[object], parsed: Sequence[FilterNode]
    ) -> dict[UUID, list[object]]:
        result: dict[UUID, list[object]] = {row.id: [] for row in self.rows}
        for payload, item in zip(raw, parsed, strict=True):
            if isinstance(item, FilterGroup):
                children = payload.get("filters") if is_string_object(payload) else None
                if not is_object_array(children):
                    continue
                nested = await self.project(children, item.filters)
                for row in self.rows:
                    result[row.id].append(
                        {"logic": item.logic, "conditions": nested[row.id]}
                    )
            elif isinstance(item, DynamicFilter) and item.operand.context in {
                "current_year",
                "current_date",
                "current_datetime",
            }:
                for row in self.rows:
                    result[row.id].append(
                        {
                            "clock": item.operand.context,
                            "left": encode(row.values.get(item.field)),
                            "op": item.operator,
                            "timeZone": item.operand.time_zone,
                        }
                    )
            else:
                key = repr((item,))
                if key not in self.memo:
                    ids: set[UUID] = set()
                    for offset in range(0, len(self.rows), 100):
                        batch = self.rows[offset : offset + 100]
                        matching = await self.reader.matching(
                            RecordQueryPlan(
                                self.decision.definition,
                                self.decision.query_selection((item,)),
                                (item,),
                            ),
                            tuple(row.id for row in batch),
                        )
                        ids.update(matching)
                    self.memo[key] = ids
                for row in self.rows:
                    result[row.id].append(row.id in self.memo[key])
        return result
