"""Native PostgreSQL checks generated from validated field metadata."""

from __future__ import annotations

from decimal import Decimal
from typing import TYPE_CHECKING

from sqlalchemy import (
    CheckConstraint,
    Numeric,
    Text,
    and_,
    cast,
    func,
    literal,
    or_,
    type_coerce,
)
from sqlalchemy.dialects.postgresql import ARRAY

from mp_crm.fields.catalogue import ARRAY_TYPES, DURATION_MAX_SECONDS, MAX_ARRAY_ITEMS
from mp_crm.fields.configuration import option_keys

if TYPE_CHECKING:
    from sqlalchemy import Table
    from sqlalchemy.sql.elements import ColumnElement

    from mp_crm.records.models import FieldDefinition


def constraint_name(field: FieldDefinition) -> str:
    return "ck_field_" + field.id.hex


def _numeric_constraints(
    column: ColumnElement[object], field: FieldDefinition
) -> list[ColumnElement[bool]]:
    rules: list[ColumnElement[bool]] = []
    for key, lower_bound in (("min", True), ("max", False)):
        value = field.config.get(key)
        if value is not None:
            bound = Decimal(str(value))
            rules.append(column >= bound if lower_bound else column <= bound)
    if field.type == "duration":
        rules.extend((column >= 0, column <= DURATION_MAX_SECONDS))
    if field.type in {"decimal", "currency"}:
        rules.extend(
            column != cast(literal(value), Numeric())
            for value in ("NaN", "Infinity", "-Infinity")
        )
        precision = field.config.get("precision")
        if isinstance(precision, int):
            rules.append(func.scale(column) <= precision)
    return rules


def _text_constraints(
    column: ColumnElement[object], field: FieldDefinition
) -> list[ColumnElement[bool]]:
    text_column = type_coerce(column, Text())
    rules: list[ColumnElement[bool]] = []
    minimum, maximum = field.config.get("minLength"), field.config.get("maxLength")
    if isinstance(minimum, int):
        rules.append(func.char_length(text_column) >= minimum)
    if isinstance(maximum, int):
        rules.append(func.char_length(text_column) <= maximum)
    return rules


def _array_constraints(
    column: ColumnElement[object], field: FieldDefinition
) -> list[ColumnElement[bool]]:
    minimum = field.config.get("minItems", 0)
    maximum = field.config.get("maxItems", MAX_ARRAY_ITEMS)
    rules = [
        func.cardinality(column) >= minimum,
        func.cardinality(column) <= maximum,
        or_(func.cardinality(column) == 0, func.array_ndims(column) == 1),
        func.array_position(column, None).is_(None),
    ]
    if field.type == "multi_enum":
        options = literal(list(option_keys(field.config)), type_=ARRAY(Text()))
        rules.append(column.bool_op("<@")(options))
    return rules


def field_constraint(table: Table, field: FieldDefinition) -> CheckConstraint | None:
    if field.archived:
        return None
    column = table.c[field.key]
    rules: list[ColumnElement[bool]] = []
    if field.type == "boolean" and field.config.get("nullable") is False:
        rules.append(column.is_not(None))
    if field.type in {"integer", "decimal", "currency", "duration"}:
        rules.extend(_numeric_constraints(column, field))
    if field.type in {"short_text", "long_text", "url", "email", "phone"}:
        rules.extend(_text_constraints(column, field))
    if field.type == "enum":
        rules.append(column.in_(option_keys(field.config)))
    if field.type in ARRAY_TYPES:
        rules.extend(_array_constraints(column, field))
    if not rules:
        return None
    return CheckConstraint(and_(*rules), name=constraint_name(field))
