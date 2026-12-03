"""Typed constants for metadata-driven date/time and duration conditions."""

from datetime import date, datetime
from fractions import Fraction

from mp_crm.calculations.errors import CalculationError
from mp_crm.calculations.numeric import rational

MAX_DURATION_SECONDS = 315576000


def _decode(name: str, value: object) -> object:
    """Decode a constant without coercing arbitrary text or losing its time zone."""
    if name == "durationValue":
        number = rational(value)
        if number.denominator != 1 or not 0 <= number <= MAX_DURATION_SECONDS:
            raise ValueError
        return Fraction(number.numerator)
    if not isinstance(value, str):
        raise TypeError
    if name == "dateValue":
        result = date.fromisoformat(value)
        if result.isoformat() != value:
            raise ValueError
        return result
    if name == "datetimeValue":
        result_datetime = datetime.fromisoformat(value)
        if result_datetime.tzinfo is None:
            raise ValueError
        return result_datetime
    message = "Unknown typed calculation literal"
    raise CalculationError(message)


def typed_literal(name: str, value: object) -> object:
    try:
        return _decode(name, value)
    except (ValueError, TypeError, OverflowError) as error:
        message = "Invalid typed calculation literal"
        raise CalculationError(message) from error
