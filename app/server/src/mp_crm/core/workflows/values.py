"""Resolve structured mappings through the bounded, typed expression language."""

from dataclasses import dataclass, replace
from datetime import date, datetime
from decimal import Decimal
from fractions import Fraction
from typing import cast
from uuid import UUID

from pydantic import JsonValue, TypeAdapter

from mp_crm.calculations.ast_nodes import Expression
from mp_crm.calculations.errors import CalculationError
from mp_crm.calculations.interpreter import Budget
from mp_crm.calculations.numeric import decimal_text
from mp_crm.calculations.value_codec import output, template_text
from mp_crm.core.workflows.errors import WorkflowConfigurationError, invalid
from mp_crm.core.workflows.expressions import (
    evaluate,
    expression,
    expression_compatible,
    infer,
    mapping_kind,
    mapping_references,
    mapping_source,
    mapping_type,
    symbolic,
    template,
)
from mp_crm.core.workflows.value_types import ValueType, decode_type
from mp_crm.records.codec import decode, encode
from mp_crm.records.errors import fail_value
from mp_crm.records.models import FieldDefinition
from mp_crm.records.value_predicate import value_matches

__all__ = ["condition", "resolve", "resolve_bound", "symbolic"]

JSON_VALUE: TypeAdapter[JsonValue] = TypeAdapter(JsonValue)


@dataclass(frozen=True)
class _ExpressionContext:
    values: dict[str, JsonValue]
    sources: dict[str, ValueType] | None = None


def resolve(value: JsonValue, context: dict[str, JsonValue]) -> JsonValue:
    return resolve_bound(value, context)


def resolve_input_bindings(
    bindings: dict[str, JsonValue],
) -> dict[str, JsonValue]:
    """Resolve explicit manual inputs before a workflow context exists."""
    budget = Budget()
    context = _ExpressionContext({}, {})
    result: dict[str, JsonValue] = {}
    try:
        for key, value in bindings.items():
            budget.spend()
            if mapping_kind(value) not in {"$expr", "$template"}:
                fail_value("Manual input bindings require an expression or template")
            result[key] = _mapping(value, context, None, budget, strict_arithmetic=True)
    except (CalculationError, WorkflowConfigurationError) as error:
        fail_value(str(error))
    return result


def resolve_bound(
    value: JsonValue, context: dict[str, JsonValue], binding: JsonValue = None
) -> JsonValue:
    sources: dict[str, ValueType] | None = None
    targets: dict[str, ValueType] = {}
    if isinstance(binding, dict):
        raw_sources, raw_targets = binding.get("sources"), binding.get("targets")
        if isinstance(raw_sources, dict):
            sources = {key: decode_type(item) for key, item in raw_sources.items()}
        if isinstance(raw_targets, dict):
            targets = {key: decode_type(item) for key, item in raw_targets.items()}
    try:
        return _resolve(
            value, _ExpressionContext(_context(context), sources), targets, "", Budget()
        )
    except CalculationError as error:
        return invalid(str(error))


def _context(context: dict[str, JsonValue]) -> dict[str, JsonValue]:
    inputs = context.get("input")
    if "trigger" in context or not isinstance(inputs, dict):
        return context
    trigger = inputs.get("trigger")
    if isinstance(trigger, dict):
        return {**context, "trigger": trigger}
    record = inputs.get("record")
    if not isinstance(record, dict):
        return context
    values = record.get("values", {})
    return {
        **context,
        "trigger": {
            **(values if isinstance(values, dict) else {}),
            **{key: item for key, item in record.items() if key != "values"},
            "recordId": inputs.get("recordId", record.get("id")),
        },
    }


def _read(reference: str, context: dict[str, JsonValue]) -> JsonValue:
    current: JsonValue = context
    parts = reference.split(".")
    for index, part in enumerate(parts):
        if index == len(parts) - 2 and isinstance(current, dict):
            projected = ".".join(parts[index:])
            if projected in current:
                return current[projected]
        if isinstance(current, dict) and part in current:
            current = cast("dict[str, JsonValue]", current)[part]
        elif (
            isinstance(current, list) and part.isdecimal() and int(part) < len(current)
        ):
            current = cast("list[JsonValue]", current)[int(part)]
        else:
            return invalid(f"Unavailable reference: {reference}")
    return current


def _resolve(
    value: JsonValue,
    context: _ExpressionContext,
    targets: dict[str, ValueType],
    path: str,
    budget: Budget,
) -> JsonValue:
    budget.spend()
    tag = mapping_kind(value)
    if tag == "$ref":
        return _read(mapping_source(value).source, context.values)
    if tag in {"$expr", "$template"}:
        return _mapping(value, context, targets.get(path), budget)
    if isinstance(value, dict):
        return {
            key: _resolve(item, context, targets, f"{path}.{key}".lstrip("."), budget)
            for key, item in value.items()
        }
    if isinstance(value, list):
        return [
            _resolve(item, context, targets, f"{path}.{index}".lstrip("."), budget)
            for index, item in enumerate(value)
        ]
    return value


def _mapping(
    value: JsonValue,
    context: _ExpressionContext,
    target: ValueType | None,
    budget: Budget,
    *,
    strict_arithmetic: bool = False,
) -> JsonValue:
    raw = {path: _read(path, context.values) for path in mapping_references(value)}
    types = (
        context.sources
        if context.sources is not None
        else {path: _runtime_type(item) for path, item in raw.items()}
    )
    result_type = mapping_type(value, types)
    if target and not expression_compatible(result_type, target):
        return invalid(f"Incompatible workflow expression → {target.kind}")
    decoded = {path: _decode(item, types[path]) for path, item in raw.items()}
    authored = mapping_source(value)
    strict_arithmetic = strict_arithmetic or authored.strict_arithmetic
    if mapping_kind(value) == "$expr":
        return _wire(
            evaluate(
                expression(authored.program_source),
                decoded,
                budget,
                strict_arithmetic=strict_arithmetic,
            ),
            target or result_type,
        )
    chunks: list[str] = []
    for chunk in template(authored.source):
        if isinstance(chunk, Expression):
            item = _wire(
                evaluate(chunk, decoded, budget, strict_arithmetic=strict_arithmetic),
                infer(chunk, types),
            )
            chunks.append(template_text(item))
        else:
            chunks.append(chunk)
    return "".join(chunks)


def _runtime_type(value: JsonValue) -> ValueType:
    if value is None:
        return ValueType("null")
    if isinstance(value, bool):
        return ValueType("boolean")
    if isinstance(value, int):
        return ValueType("integer")
    if isinstance(value, str):
        return ValueType("short_text")
    return ValueType("json")


def _field(value: ValueType) -> FieldDefinition:
    return FieldDefinition(
        UUID(int=0),
        "expression",
        value.kind,
        required=False,
        has_default=False,
        default=None,
        config={"precision": value.precision} if value.precision is not None else {},
    )


def _decode(value: JsonValue, source: ValueType) -> object:
    if (
        source.kind
        in {"integer", "decimal", "currency", "date", "datetime", "duration"}
        and not source.many
    ):
        return decode(_field(source), value)
    if isinstance(value, list):
        return tuple(value)
    return value


def _wire(value: object, target: ValueType) -> JsonValue:
    if value is None:
        return None
    if (
        target.kind in {"integer", "decimal", "currency", "duration"}
        and not target.many
    ):
        return JSON_VALUE.validate_python(encode(output(_field(target), value)))
    if isinstance(value, Fraction):
        return (
            value.numerator
            if value.denominator == 1
            else decimal_text(value, 12).rstrip("0").rstrip(".")
        )
    if isinstance(value, (date, datetime, Decimal)):
        return JSON_VALUE.validate_python(encode(value))
    if isinstance(value, tuple):
        item_type = replace(target, many=False)
        return [_wire(item, item_type) for item in cast("tuple[object, ...]", value)]
    return JSON_VALUE.validate_python(value)


def condition(config: dict[str, JsonValue], kind: str | None = None) -> bool:
    if kind in {"decimal", "date", "datetime"} and config.get("operator") != "exists":
        return _typed_condition(config, kind)
    return _json_condition(config)


def _json_condition(config: dict[str, JsonValue]) -> bool:
    left, right = config.get("left"), config.get("right")
    operator = config.get("operator")
    if operator in {"equals", "not_equals"}:
        # JSON equality includes the top-level JSON type and treats null as a value.
        return value_matches(
            "eq" if operator == "equals" else "ne",
            (type(left), left),
            (type(right), right),
        )
    if operator == "exists":
        return value_matches("is_not_null", left, None)
    if operator == "contains" and isinstance(left, list):
        return value_matches("in", right, tuple(left))
    if operator == "contains" and isinstance(left, str):
        return value_matches("contains", left, right)
    if operator in {"gt", "gte", "lt", "lte"}:
        if type(left) not in {int, float} or type(right) not in {int, float}:
            invalid("Ordered comparison needs numbers")
        return value_matches(str(operator), left, right)
    return invalid("Unsupported condition")


def _typed_condition(config: dict[str, JsonValue], kind: str) -> bool:
    def value(key: str) -> Decimal | date | None:
        raw = config.get(key)
        if kind == "decimal" and type(raw) in {int, float}:
            raw = str(raw)
        decoded = decode(
            FieldDefinition(
                UUID(int=0), key, kind, required=False, has_default=False, default=None
            ),
            raw,
        )
        if decoded is None or isinstance(decoded, (Decimal, date)):
            return decoded
        return invalid("Invalid typed condition value")

    left, right = value("left"), value("right")
    operation = config.get("operator")
    if operation in {"equals", "not_equals"}:
        # The durable workflow wire contract represents an explicit null operand.
        return value_matches("eq" if operation == "equals" else "ne", (left,), (right,))
    if operation in {"gt", "gte", "lt", "lte"}:
        return value_matches(str(operation), left, right)
    return invalid("Unsupported typed condition")
