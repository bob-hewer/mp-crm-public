"""Convert calculated results through the ordinary field codec without float loss."""

from __future__ import annotations

from dataclasses import replace
from datetime import date, datetime
from decimal import Decimal
from fractions import Fraction
from typing import TYPE_CHECKING

from mp_crm.calculations.errors import CalculationError
from mp_crm.calculations.numeric import decimal_text, rational
from mp_crm.core.contracts.value_shapes import is_object_tuple
from mp_crm.fields.catalogue import CONTACT_TYPES
from mp_crm.records.codec import decode, encode

if TYPE_CHECKING:
    from mp_crm.records.models import FieldDefinition, ScalarValue


def template_text(value: object) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, Fraction):
        return (
            str(value.numerator)
            if value.denominator == 1
            else decimal_text(value, 12).rstrip("0").rstrip(".")
        )
    if isinstance(value, (date, datetime, Decimal)):
        return str(encode(value))
    if isinstance(value, (str, int, float)):
        return str(value)
    message = "Template expressions require scalar values"
    raise CalculationError(message)


def output(field: FieldDefinition, value: object) -> ScalarValue:
    target = replace(
        field,
        type=field.value_type,
        config=field.result_config
        if field.type in {"lookup", "rollup", "expression"}
        else field.config,
        calculation=None,
        storage="column",
    )
    if value is None:
        return decode(target, None)
    if target.type in {"integer", "duration"}:
        number = rational(value)
        if number.denominator != 1:
            error_message = "Integer calculation result is not an exact integer"
            raise CalculationError(error_message)
        value = number.numerator
    elif target.type in {"decimal", "currency"}:
        places = target.config.get("precision", 12)
        if type(places) is not int:
            error_message = "Invalid calculated precision"
            raise CalculationError(error_message)
        value = decimal_text(rational(value), places)
    elif is_object_tuple(value):
        value = list(value)
    elif isinstance(value, (Decimal, Fraction)):
        error_message = "Numeric result is incompatible with target field"
        raise CalculationError(error_message)
    elif isinstance(value, (date, datetime)):
        value = encode(value)
    elif not isinstance(value, (str, bool, int)):
        message = "Unsupported calculation result value"
        raise CalculationError(message)
    return decode(target, value)


def preserved_contact_output(field: FieldDefinition, value: object) -> ScalarValue:
    """Keep a proven old contact projection; never used for ordinary inputs."""
    if field.type != "lookup" or field.value_type not in CONTACT_TYPES:
        message = "Only a proven contact Lookup may preserve legacy output"
        raise CalculationError(message)
    target = replace(
        field,
        type="string_array" if field.value_type.startswith("multi_") else "long_text",
        result_type=None,
        config=field.result_config,
        calculation=None,
    )
    if is_object_tuple(value):
        value = list(value)
    return decode(target, value)
