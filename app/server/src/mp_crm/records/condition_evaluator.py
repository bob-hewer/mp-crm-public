"""Canonical snapshot predicates and authorized live relation operands."""

from __future__ import annotations

from dataclasses import replace
from operator import not_
from typing import TYPE_CHECKING

from mp_crm.core.access.relation_filter_scope import relation_filter_scope
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.records import filter_expression
from mp_crm.records.field_catalogue import readable_field
from mp_crm.records.filter_matcher import ConditionContext, matches_filters
from mp_crm.records.filters import (
    TASK_RESOURCE_OPERATORS,
    DynamicFilter,
    FilterGroup,
    RelationFilter,
)
from mp_crm.records.predicate_program import group_value, relation_predicate

if TYPE_CHECKING:
    from mp_crm.core.access.decision import RecordDecision
    from mp_crm.records.filters import FilterNode
    from mp_crm.records.reader import RecordReader


class ConditionEvaluator:
    def __init__(
        self,
        reader: RecordReader,
        decision: RecordDecision,
        values: dict[str, object],
        context: ConditionContext,
    ) -> None:
        snapshot = context.snapshot
        self.reader, self.decision = reader, decision
        self.values = dict(snapshot.values) if snapshot is not None else values
        self.context = (
            replace(
                context,
                relation_values=snapshot.relation_values,
                sources=snapshot.sources,
            )
            if snapshot is not None
            else context
        )

    async def matches(self, raw: object, item: FilterNode) -> bool:
        if isinstance(item, FilterGroup):
            children = raw.get("filters") if is_string_object(raw) else None
            if not is_object_array(children):
                return False
            checks = [
                await self.matches(payload, child)
                for payload, child in zip(children, item.filters, strict=True)
            ]
            return group_value(item.logic, checks) is True
        snapshot_relation = (
            self.context.relation_values is not None
            and item.field in self.context.relation_values
        )
        if (
            isinstance(item, RelationFilter)
            and item.operator in TASK_RESOURCE_OPERATORS
        ):
            reference = item.single_reference()
            board = self.values.get("boardId")
            requested = None
            if (
                self.context.relation_values is not None
                and item.field in self.context.relation_values
            ):
                rows = self.context.relation_values[item.field]
                requested = is_object_array(rows) and any(
                    is_string_object(row)
                    and row.get("objectKey") == reference.object_key
                    and row.get("recordId") == str(reference.record_id)
                    for row in rows
                )
            matched = await self.reader.task_resource_matches(
                relation_filter_scope(
                    self.decision, item.field, effective_resource=True
                ),
                reference.record_id,
                self.context.record_id,
                board if isinstance(board, str) else None,
                requested=requested,
            )
            return relation_predicate(item.operator, matched, lambda: not matched, not_)
        snapshot_source = (
            isinstance(item, DynamicFilter)
            and item.operand.path is not None
            and self.context.sources is not None
            and item.operand.source_key in self.context.sources
        )
        query = (
            isinstance(item, RelationFilter)
            and (not snapshot_relation or item.operator == "has_blocking")
        ) or (
            isinstance(item, DynamicFilter)
            and (
                (
                    readable_field(self.decision.definition, item.field).type
                    in {"relation", "relation_many"}
                    and not snapshot_relation
                )
                or (
                    item.operand.path is not None
                    and "." in item.operand.path
                    and not snapshot_source
                )
            )
        )
        if isinstance(item, DynamicFilter) and item.operand.expression is not None:
            query = any(
                "." in path and path not in (self.context.sources or {})
                for path in filter_expression.paths(item.operand.expression)
            )
        if not query:
            return matches_filters(
                (item,), self.values, self.decision.definition, self.context
            )
        if self.context.record_id is None:
            return False
        selection = replace(
            self.decision.query_selection((item,)), record_ids=(self.context.record_id,)
        )
        return bool(
            await self.reader.count(
                self.decision.definition.key, filters=[raw], selection=selection
            )
        )
