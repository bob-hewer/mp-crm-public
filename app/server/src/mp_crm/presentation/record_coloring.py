"""Apply global colors through the existing authorized record reader."""

from typing import TYPE_CHECKING, cast

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.presentation.live_coloring import contains_clock, live_color_rules
from mp_crm.presentation.parsing import COLOR
from mp_crm.records.filters import DynamicFilter, iter_filters
from mp_crm.records.query import RecordQueryPlan
from mp_crm.records.reader import RecordReader

if TYPE_CHECKING:
    from collections.abc import Sequence
    from uuid import UUID

    from mp_crm.core.access.decision import RecordDecision
    from mp_crm.presentation.coloring import ColoringSpec
    from mp_crm.records.models import RecordResult


class RecordColoring:
    def __init__(self, reader: RecordReader) -> None:
        self._reader = reader

    async def decorate(
        self,
        decision: "RecordDecision",
        spec: "ColoringSpec | None",
        rows: "Sequence[RecordResult]",
    ) -> "tuple[dict[UUID, str], dict[UUID, list[dict[str, object]]]]":
        plans: dict[str, RecordQueryPlan] = {}
        for rule in spec.rules if spec else ():
            try:
                plan = decision.query_plan(rule.filters)
            except AccessDeniedError:
                continue
            plans[repr(plan.filters)] = plan
        live = any(
            contains_clock(plan.filters)
            or any(
                isinstance(item, DynamicFilter)
                and any("." in path for path in item.operand.paths)
                for item in iter_filters(plan.filters)
            )
            for plan in plans.values()
        )
        if live:
            for plan in tuple(plans.values()):
                for item in iter_filters(plan.filters):
                    if contains_clock((item,)):
                        continue
                    plans.setdefault(
                        repr((item,)),
                        RecordQueryPlan(
                            decision.definition,
                            decision.query_selection((item,)),
                            (item,),
                        ),
                    )
        memo: dict[str, set[UUID]] = {key: set() for key in plans}
        for offset in range(0, len(rows), 100):
            matches = await self._reader.matching_many(
                tuple(plans.values()),
                tuple(row.id for row in rows[offset : offset + 100]),
            )
            for key, ids in zip(plans, matches, strict=True):
                memo[key].update(ids)
        return (
            await self.colors(decision, spec, rows, memo=memo),
            await live_color_rules(self._reader, decision, spec, rows, memo),
        )

    async def live_rules(
        self,
        decision: "RecordDecision",
        spec: "ColoringSpec | None",
        rows: "Sequence[RecordResult]",
    ) -> "dict[UUID, list[dict[str, object]]]":
        return await live_color_rules(self._reader, decision, spec, rows)

    async def colors(
        self,
        decision: "RecordDecision",
        spec: "ColoringSpec | None",
        rows: "Sequence[RecordResult]",
        *,
        memo: "dict[str, set[UUID]] | None" = None,
    ) -> "dict[UUID, str]":
        if spec is None or not rows:
            return {}
        result: dict[UUID, str] = {}
        if spec.field:
            if not decision.field_readable(spec.field):
                return result
            options = cast(
                "list[dict[str, object]]",
                decision.definition.field(spec.field).config.get("options", []),
            )
            palette = {
                str(option["key"]): str(option["color"])
                for option in options
                if isinstance(option.get("color"), str)
                and COLOR.fullmatch(str(option["color"]))
            }
            for row in rows:
                color = palette.get(str(row.values.get(spec.field)))
                if color:
                    result[row.id] = color
            return result
        # First matching rule wins. Evaluate in bounded batches, before projection,
        # but only when every driver is readable under the current policy.
        for rule in spec.rules:
            try:
                plan = decision.query_plan(rule.filters)
            except AccessDeniedError:
                continue
            remaining = tuple(row.id for row in rows if row.id not in result)
            if memo is not None:
                result.update(
                    dict.fromkeys(
                        (
                            record_id
                            for record_id in remaining
                            if record_id in memo[repr(plan.filters)]
                        ),
                        rule.color,
                    )
                )
                continue
            for offset in range(0, len(remaining), 100):
                batch = remaining[offset : offset + 100]
                matching = await self._reader.matching(plan, batch)
                result.update(dict.fromkeys(matching, rule.color))
        return result
