"""Exact numeric field values; presentation precision never rounds silently."""

from __future__ import annotations

import re
from decimal import Decimal, InvalidOperation
from typing import TYPE_CHECKING

from mp_crm.fields.catalogue import (
    BIGINT_MAX,
    BIGINT_MIN,
    DURATION_MAX_SECONDS,
    NUMERIC_FRACTION_DIGITS,
    NUMERIC_INTEGER_DIGITS,
)
from mp_crm.records.errors import fail_rule

if TYPE_CHECKING:
    from mp_crm.records.models import FieldDefinition


_CURRENCY_VALUE = re.compile(r"-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?")


def _range(field: FieldDefinition, value: int | Decimal) -> None:
    minimum, maximum = field.config.get("min"), field.config.get("max")
    if minimum is not None and value < Decimal(str(minimum)):
        fail_rule("is below its minimum", field=field.key)
    if maximum is not None and value > Decimal(str(maximum)):
        fail_rule("is above its maximum", field=field.key)


def integer(field: FieldDefinition, value: object) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        fail_rule("must be an integer", field=field.key)
    if not BIGINT_MIN <= value <= BIGINT_MAX:
        fail_rule("exceeds PostgreSQL bigint range", field=field.key)
    _range(field, value)
    return value


def duration(field: FieldDefinition, value: object) -> int:
    result = integer(field, value)
    if not 0 <= result <= DURATION_MAX_SECONDS:
        fail_rule("must be supported non-negative whole seconds", field=field.key)
    return result


def decimal(field: FieldDefinition, value: object) -> Decimal:
    if not isinstance(value, str):
        fail_rule("must be a decimal string", field=field.key)
    if field.type == "currency" and not _CURRENCY_VALUE.fullmatch(value):
        fail_rule("must be a plain exact currency string", field=field.key)
    try:
        result = Decimal(value)
    except InvalidOperation:
        fail_rule("must be a decimal string", field=field.key)
    if not result.is_finite():
        fail_rule("must be a finite decimal", field=field.key)
    exponent = result.as_tuple().exponent
    if isinstance(exponent, int) and (
        max(result.adjusted() + 1, 0) > NUMERIC_INTEGER_DIGITS
        or max(-exponent, 0) > NUMERIC_FRACTION_DIGITS
    ):
        fail_rule("exceeds PostgreSQL numeric capacity", field=field.key)
    precision = field.config.get("precision")
    if (
        isinstance(precision, int)
        and isinstance(exponent, int)
        and -exponent > precision
    ):
        fail_rule("exceeds configured decimal precision", field=field.key)
    _range(field, result)
    return result
