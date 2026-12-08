"""Closed pure function catalogue. No attribute dispatch or external execution."""

from collections.abc import Callable
from datetime import UTC, datetime
from fractions import Fraction
from math import ceil, floor
from typing import cast

from mp_crm.calculations.errors import CalculationError, CalculationLimitError
from mp_crm.calculations.numeric import rational, round_fraction
from mp_crm.calculations.typed_literals import typed_literal

MAX_STRING = 100_000


def text(value: object) -> str:
    if not isinstance(value, str):
        message = "String function received a nonstring value"
        raise CalculationError(message)
    if len(value) > MAX_STRING:
        message = "String result exceeds calculation limit"
        raise CalculationLimitError(message)
    return value


def whole(value: object) -> int:
    number = rational(value)
    if number.denominator != 1 or number < 0:
        message = "Function requires a nonnegative integer"
        raise CalculationError(message)
    return number.numerator


def _round(values: tuple[object, ...]) -> Fraction:
    maximum_arguments = 2
    if not 1 <= len(values) <= maximum_arguments:
        message = "round requires a value and optional decimal places"
        raise CalculationError(message)
    value = rational(values[0])
    optional_places = values[1:]
    places = whole(optional_places[0]) if optional_places else 0
    return round_fraction(value, places)


def _length(values: tuple[object, ...]) -> Fraction:
    value = values[0]
    if isinstance(value, str):
        return Fraction(len(value))
    if isinstance(value, tuple):
        return Fraction(len(cast("tuple[object, ...]", value)))
    message = "length requires text or a string array"
    raise CalculationError(message)


def _right(values: tuple[object, ...]) -> str:
    size = whole(values[1])
    value = text(values[0])
    return value[-size:] if size else ""


def _elapsed_seconds(
    values: tuple[object, ...], evaluation_time: datetime | None = None
) -> int:
    value = values[0]
    if not isinstance(value, datetime) or value.tzinfo is None:
        message = "elapsedSeconds requires a timezone-aware datetime"
        raise CalculationError(message)
    return max(0, int(((evaluation_time or datetime.now(UTC)) - value).total_seconds()))


_HANDLERS: dict[str, Callable[[tuple[object, ...]], object]] = {
    "elapsedSeconds": _elapsed_seconds,
    "dateValue": lambda values: typed_literal("dateValue", values[0]),
    "datetimeValue": lambda values: typed_literal("datetimeValue", values[0]),
    "durationValue": lambda values: typed_literal("durationValue", values[0]),
    "coalesce": lambda values: next((v for v in values if v is not None), None),
    "min": lambda values: min(rational(v) for v in values),
    "max": lambda values: max(rational(v) for v in values),
    "abs": lambda values: abs(rational(values[0])),
    "floor": lambda values: Fraction(floor(rational(values[0]))),
    "ceil": lambda values: Fraction(ceil(rational(values[0]))),
    "round": _round,
    "length": _length,
    "concat": lambda values: text("".join(text(v) for v in values)),
    "lower": lambda values: text(text(values[0]).lower()),
    "upper": lambda values: text(text(values[0]).upper()),
    "trim": lambda values: text(values[0]).strip(),
    "contains": lambda values: text(values[1]) in text(values[0]),
    "startsWith": lambda values: text(values[0]).startswith(text(values[1])),
    "endsWith": lambda values: text(values[0]).endswith(text(values[1])),
    "left": lambda values: text(values[0])[: whole(values[1])],
    "right": _right,
}
FUNCTIONS = frozenset(_HANDLERS)


def invoke(
    name: str, values: tuple[object, ...], *, evaluation_time: datetime | None = None
) -> object:
    handler = _HANDLERS.get(name)
    if handler is None:
        message = "Unknown formula function"
        raise CalculationError(message)
    if name != "coalesce" and any(value is None for value in values):
        return None
    if name == "elapsedSeconds":
        return _elapsed_seconds(values, evaluation_time)
    return handler(values)
