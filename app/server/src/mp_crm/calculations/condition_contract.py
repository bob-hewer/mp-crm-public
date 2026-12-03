"""Reuse the record condition contract for related-record calculations."""

from __future__ import annotations

from dataclasses import replace
from typing import TYPE_CHECKING

from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.records import filter_expression
from mp_crm.records.condition_types import condition_types
from mp_crm.records.dynamic_values import dynamic_operand, require_compatible
from mp_crm.records.errors import fail_value
from mp_crm.records.filters import (
    DynamicFilter,
    FilterNode,
    iter_filters,
    parse_filters,
)

if TYPE_CHECKING:
    from collections.abc import Callable, Sequence

    from mp_crm.records.models import FieldDefinition, ObjectDefinition


def condition_fields(filters: Sequence[object]) -> set[str]:
    names: set[str] = set()
    for raw in filters:
        if not is_string_object(raw):
            fail_value("Condition must be an object")
        children = raw.get("filters")
        if is_object_array(children):
            names.update(condition_fields(children))
        field = raw.get("field")
        if isinstance(field, str):
            names.add(field)
        operand = dynamic_operand(raw.get("value"))
        if operand and operand.expression is not None:
            names.update(filter_expression.paths(operand.expression))
        if operand and operand.path:
            names.add(operand.path)
    return names


def calculation_conditions(
    raw: Sequence[object],
    definition: ObjectDefinition,
    resolve: Callable[[str], FieldDefinition],
) -> tuple[ObjectDefinition, tuple[FilterNode, ...]]:
    fields = tuple(
        replace(resolve(name), key=name, query_filter=True, storage="column")
        for name in sorted(condition_fields(raw))
    )
    projected = replace(definition, fields=fields)
    parsed = parse_filters(
        [_literal_shape(item, projected) for item in raw], projected, allow_paths=True
    )
    for item in iter_filters(parsed):
        if isinstance(item, DynamicFilter):
            if item.operand.context in {"current_user", "current_record"}:
                fail_value(
                    "Stored calculations cannot depend on the viewing user "
                    "or record reference"
                )
            if item.operand.path:
                source_type = projected.field(item.operand.path).value_type
                source_adapter = condition_types.get(source_type)
                if (
                    item.operator in {"in", "not_in"}
                    and source_adapter
                    and source_adapter.element_type
                ):
                    source_type = source_adapter.element_type
                require_compatible(projected.field(item.field), source_type)
    return projected, parsed


def _literal_shape(raw: object, definition: ObjectDefinition) -> object:
    """Adapt historical numeric literals to the exact field codec representation."""
    if not is_string_object(raw):
        return raw
    children = raw.get("filters")
    if is_object_array(children):
        return {
            **raw,
            "filters": [_literal_shape(child, definition) for child in children],
        }
    field = raw.get("field")
    value = raw.get("value")
    if (
        isinstance(field, str)
        and isinstance(value, int)
        and not isinstance(value, bool)
        and definition.field(field).value_type in {"decimal", "currency"}
    ):
        return {**raw, "value": str(value)}
    return raw
