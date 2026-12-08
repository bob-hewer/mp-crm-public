"""Explicit, bounded scalar/array conversions for unstructured workflow JSON."""

from datetime import date
from decimal import Decimal, InvalidOperation
from fractions import Fraction
from typing import cast

from mp_crm.calculations.errors import CalculationError, CalculationLimitError
from mp_crm.calculations.functions import text
from mp_crm.calculations.numeric import MAX_BITS, MAX_PRECISION, decimal_text, rational
from mp_crm.core.workflows.limits import MAX_ITERATIONS
from mp_crm.core.workflows.value_types import ValueType
from mp_crm.records.codec import encode

CONVERSIONS = frozenset({"number", "string", "array"})
ARRAY_KINDS = frozenset(
    {"string_array", "multi_enum", "multi_url", "multi_email", "multi_phone", "records"}
)
NUMERIC_INPUTS = frozenset(
    {
        "json",
        "null",
        "number",
        "integer",
        "decimal",
        "currency",
        "duration",
        "short_text",
        "long_text",
        "auto_number",
        "url",
        "enum",
        "choice",
    }
)


def conversion_type(name: str, args: tuple[ValueType, ...]) -> ValueType:
    if len(args) != 1:
        message = f"{name} requires exactly one argument"
        raise CalculationError(message)
    source = args[0]
    if name == "array":
        if source.kind != "json" and not source.many and source.kind not in ARRAY_KINDS:
            message = "array requires a JSON array or collection"
            raise CalculationError(message)
        return ValueType("json", many=True)
    if source.many or source.polymorphic or source.kind in ARRAY_KINDS:
        message = f"{name} requires a scalar value"
        raise CalculationError(message)
    if name == "number" and source.kind not in NUMERIC_INPUTS:
        message = "number requires a numeric value or decimal text"
        raise CalculationError(message)
    return ValueType("number" if name == "number" else "short_text")


def _decimal(value: str | float | Decimal) -> Decimal:
    if isinstance(value, str) and len(value) > MAX_BITS:
        message = "Numeric text exceeds calculation limits"
        raise CalculationLimitError(message)
    try:
        result = value if isinstance(value, Decimal) else Decimal(str(value))
    except InvalidOperation as error:
        message = "number requires finite numeric values or decimal text"
        raise CalculationError(message) from error
    if not result.is_finite():
        message = "number requires finite numeric values"
        raise CalculationError(message)
    digits = result.as_tuple()
    # Check before Fraction creates powers of ten from an untrusted exponent.
    if (
        not isinstance(digits.exponent, int)
        or len(digits.digits) > MAX_BITS
        or abs(digits.exponent) > MAX_BITS
    ):
        message = "Numeric intermediate exceeds calculation limits"
        raise CalculationLimitError(message)
    return result


def _number(value: object) -> Fraction | None:
    if value is None:
        return None
    if isinstance(value, bool):
        message = "number does not convert boolean values"
        raise CalculationError(message)
    if isinstance(value, (str, float, Decimal)):
        return rational(_decimal(value))
    return rational(value)


def _string(value: object) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, str):
        return text(value)
    if isinstance(value, (int, float, Decimal, Fraction)):
        number = _number(value)
        if number is not None:
            return decimal_text(number, MAX_PRECISION).rstrip("0").rstrip(".")
    if isinstance(value, date):
        return str(encode(value))
    message = "string requires a scalar value"
    raise CalculationError(message)


def _array(value: object) -> tuple[object, ...]:
    if not isinstance(value, (list, tuple)):
        message = "array requires a JSON array"
        raise CalculationError(message)
    items = cast("list[object] | tuple[object, ...]", value)
    if len(items) > MAX_ITERATIONS:
        message = "Array exceeds the workflow iteration limit"
        raise CalculationLimitError(message)
    return tuple(items)


def convert(name: str, value: object) -> object:
    if name == "number":
        return _number(value)
    if name == "string":
        return _string(value)
    return _array(value)
