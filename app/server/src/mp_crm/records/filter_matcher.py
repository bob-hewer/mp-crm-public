"""Evaluate validated filters on event snapshots with SQL NULL semantics."""

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import UTC, date, datetime
from decimal import Decimal
from operator import not_
from typing import Literal, cast
from uuid import UUID
from zoneinfo import ZoneInfo

from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.records import filter_expression
from mp_crm.records.codec import decode
from mp_crm.records.errors import fail_value
from mp_crm.records.field_catalogue import AUTHOR_KEYS, readable_field
from mp_crm.records.filters import (
    TASK_RESOURCE_OPERATORS,
    DynamicFilter,
    FilterGroup,
    FilterNode,
    InFilter,
    IsNullFilter,
    RecordFilter,
    RelationFilter,
)
from mp_crm.records.models import ObjectDefinition, ScalarValue
from mp_crm.records.predicate_program import group_value, relation_predicate
from mp_crm.records.value_predicate import value_truth


@dataclass(frozen=True, slots=True)
class ConditionSnapshot:
    """One explicit record input, captured inside the operation's transaction."""

    values: Mapping[str, object]
    relation_values: Mapping[str, object] | None = None
    sources: Mapping[str, ScalarValue | tuple[ScalarValue, ...]] | None = None


@dataclass(frozen=True, slots=True)
class ConditionContext:
    now: datetime | None = None
    actor_id: UUID | None = None
    record_id: UUID | None = None
    object_key: str | None = None
    sources: Mapping[str, ScalarValue | tuple[ScalarValue, ...]] | None = None
    relation_values: Mapping[str, object] | None = None
    current: ConditionSnapshot | None = None
    persisted: ConditionSnapshot | None = None
    input: Literal["current", "persisted"] = "current"
    reject_expression_errors: bool = False

    @property
    def snapshot(self) -> ConditionSnapshot | None:
        return self.persisted if self.input == "persisted" else self.current


def matches_filters(
    filters: Sequence[FilterNode],
    values: Mapping[str, object],
    definition: ObjectDefinition,
    context: ConditionContext | None = None,
) -> bool:
    if context is not None and (snapshot := context.snapshot) is not None:
        values = snapshot.values
        context = replace(
            context, relation_values=snapshot.relation_values, sources=snapshot.sources
        )
    return (
        group_value(
            "and", (_matches(item, values, definition, context) for item in filters)
        )
        is True
    )


def _matches(
    item: FilterNode,
    values: Mapping[str, object],
    definition: ObjectDefinition,
    context: ConditionContext | None,
) -> bool | None:
    if isinstance(item, FilterGroup):
        checks = (
            _matches(child, values, definition, context) for child in item.filters
        )
        return group_value(item.logic, checks)
    if isinstance(item, DynamicFilter):
        return _dynamic_matches(item, values, definition, context or ConditionContext())
    if isinstance(item, RelationFilter):
        if item.operator in TASK_RESOURCE_OPERATORS:
            fail_value("Effective task resource conditions require an authorized query")
        if (
            context is not None
            and context.relation_values is not None
            and item.field in context.relation_values
        ):
            return _relation_matches(item, context.relation_values[item.field])
        fail_value(
            "Relation predicates require a live authorized query, not a value snapshot"
        )
    left = _left_value(item, values, definition, context or ConditionContext())
    right = (
        item.values
        if isinstance(item, InFilter)
        else None
        if isinstance(item, IsNullFilter)
        else item.value
    )
    return value_truth(item.operator, left, right)


def _relation_matches(item: RelationFilter, raw: object) -> bool:
    references = _reference_keys(raw)
    expected = {
        (reference.object_key, str(reference.record_id))
        for reference in item.references
    }
    if item.reference is not None:
        expected.add((item.reference.object_key, str(item.reference.record_id)))
    found = bool(references & expected)
    return relation_predicate(item.operator, found, lambda: not references, not_)


def _reference_keys(raw: object) -> set[tuple[str, str]]:
    values = (
        cast("list[object] | tuple[object, ...]", raw)
        if isinstance(raw, (list, tuple))
        else [raw]
    )
    return {
        (str(value["objectKey"]), str(value["recordId"]))
        for value in values
        if is_string_object(value) and "objectKey" in value and "recordId" in value
    }


def _expression_value(
    source_expression: str,
    values: Mapping[str, object],
    definition: ObjectDefinition,
    context: ConditionContext,
    *,
    strict_arithmetic: bool = False,
) -> object:
    sources = dict(values)
    for path in filter_expression.paths(source_expression):
        if path in values and "." not in path and values[path] is not None:
            sources[path] = decode(readable_field(definition, path), values[path])
    sources.update(context.sources or {})
    return filter_expression.result(
        source_expression,
        sources,
        strict_arithmetic=strict_arithmetic,
        reject_errors=context.reject_expression_errors,
    )


def _left_value(
    item: RecordFilter,
    values: Mapping[str, object],
    definition: ObjectDefinition,
    context: ConditionContext,
) -> object:
    if item.left is not None and item.left.expression is not None:
        return _expression_value(
            item.left.expression,
            values,
            definition,
            context,
            strict_arithmetic=item.left.strict_arithmetic,
        )
    raw = values.get(item.field)
    return None if raw is None else decode(readable_field(definition, item.field), raw)


def _dynamic_matches(  # noqa: C901, PLR0911 - shared typed operand dispatch
    item: DynamicFilter,
    values: Mapping[str, object],
    definition: ObjectDefinition,
    context: ConditionContext,
) -> bool | None:
    operand = item.operand
    raw = values.get(item.field)
    if context.relation_values is not None and item.field in context.relation_values:
        raw = context.relation_values[item.field]
    field = readable_field(definition, item.field)
    if operand.context in {"current_user", "current_record"}:
        record_id = (
            context.actor_id if operand.context == "current_user" else context.record_id
        )
        if record_id is None:
            return False
        if field.storage == "envelope" and field.key in AUTHOR_KEYS:
            return value_truth(item.operator, raw, str(record_id))
        references = _reference_keys(raw)
        target = (
            "User"
            if operand.context == "current_user"
            else context.object_key or definition.key
        )
        found = (target, str(record_id)) in references
        return relation_predicate(item.operator, found, lambda: not references, not_)
    if field.type in {"relation", "relation_many"} and operand.path:
        return _dynamic_relation(item, raw, values, context)
    left = _left_value(item, values, definition, context)
    now = (context.now or datetime.now(UTC)).replace(microsecond=0)
    if operand.context == "current_year":
        zone = ZoneInfo(operand.time_zone)
        local = left.astimezone(zone) if isinstance(left, datetime) else left
        return value_truth(
            item.operator,
            local.year if isinstance(local, date) else None,
            now.astimezone(zone).year,
        )
    if operand.expression is not None:
        right = _expression_value(
            operand.expression,
            values,
            definition,
            context,
            strict_arithmetic=operand.strict_arithmetic,
        )
    elif operand.context == "current_date":
        right = now.astimezone(ZoneInfo(operand.time_zone)).date()
    elif operand.context == "current_datetime":
        right = now
    elif operand.path:
        source = values.get(operand.path)
        source_key = operand.source_key
        right = (
            context.sources[source_key]
            if context.sources
            and source_key is not None
            and source_key in context.sources
            else (
                None
                if source is None
                else decode(readable_field(definition, operand.path), source)
            )
        )
        if isinstance(left, str):
            right = (
                tuple(
                    str(value) if isinstance(value, (int, Decimal)) else value
                    for value in right
                )
                if isinstance(right, tuple)
                else (str(right) if isinstance(right, (int, Decimal)) else right)
            )
    else:
        return False
    return value_truth(item.operator, left, right)


def _dynamic_relation(
    item: DynamicFilter,
    raw: object,
    values: Mapping[str, object],
    context: ConditionContext,
) -> bool:
    left_references = _reference_keys(raw)
    operand = item.operand
    source_key = operand.source_key
    right_raw = (
        context.sources.get(source_key)
        if context.sources and source_key
        else values.get(operand.path or "")
    )
    right_references = _reference_keys(right_raw)
    found = bool(left_references & right_references)
    return relation_predicate(item.operator, found, lambda: not left_references, not_)
