"""Bounded rational intermediates and exact half-away-from-zero output conversion."""

from decimal import Decimal
from fractions import Fraction

from mp_crm.calculations.errors import CalculationError, CalculationLimitError

MAX_BITS = 4096
MAX_PRECISION = 12


def bounded(value: Fraction) -> Fraction:
    if max(value.numerator.bit_length(), value.denominator.bit_length()) > MAX_BITS:
        error_message = "Numeric intermediate exceeds calculation limits"
        raise CalculationLimitError(error_message)
    return value


def rational(value: object) -> Fraction:
    if isinstance(value, bool) or not isinstance(value, (int, Decimal, Fraction)):
        error_message = "Numeric expression received a nonnumeric value"
        raise CalculationError(error_message)
    return bounded(Fraction(value))


def round_fraction(value: Fraction, places: int) -> Fraction:
    if type(places) is not int or not 0 <= places <= MAX_PRECISION:
        error_message = "Precision must be an integer from 0 to 12"
        raise CalculationError(error_message)
    scale = 10**places
    scaled = abs(value) * scale
    whole, remainder = divmod(scaled.numerator, scaled.denominator)
    if remainder * 2 >= scaled.denominator:
        whole += 1
    return Fraction((-whole if value < 0 else whole), scale)


def decimal_text(value: Fraction, places: int) -> str:
    rounded = round_fraction(value, places)
    scaled = int(rounded * (10**places))
    sign = "-" if scaled < 0 else ""
    if not places:
        return sign + str(abs(scaled))
    digits = str(abs(scaled)).rjust(places + 1, "0")
    return sign + digits[:-places] + "." + digits[-places:]
