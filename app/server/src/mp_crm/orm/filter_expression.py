"""Translate the bounded expression tree using bound values and authorized columns."""

from collections.abc import Callable
from decimal import Decimal, localcontext
from fractions import Fraction
from typing import Any

from sqlalchemy import (
    ARRAY,
    Date,
    DateTime,
    Integer,
    Numeric,
    String,
    and_,
    case,
    cast,
    func,
    literal,
    not_,
    or_,
)
from sqlalchemy.dialects.postgresql import array
from sqlalchemy.sql.elements import ColumnElement

from mp_crm.calculations.ast_nodes import Expression
from mp_crm.calculations.numeric import MAX_BITS, MAX_PRECISION
from mp_crm.calculations.typed_literals import MAX_DURATION_SECONDS
from mp_crm.records.errors import fail_value
from mp_crm.records.filter_expression import PREFIX


def compile_expression(  # noqa: PLR0911 - exhaustive closed AST dispatch
    node: Expression,
    source: Callable[[str], ColumnElement[Any]],
    *,
    strict_arithmetic: bool = False,
) -> ColumnElement[Any]:
    if node.kind == "reference":
        return source(str(node.value).removeprefix(PREFIX))
    if node.kind == "literal":
        value = node.value
        if isinstance(value, Fraction):
            with localcontext() as context:
                context.prec = (
                    max(len(str(abs(value.numerator))), len(str(value.denominator))) + 4
                )
                return literal(Decimal(value.numerator) / Decimal(value.denominator))
        return literal(value)
    args = [
        compile_expression(child, source, strict_arithmetic=strict_arithmetic)
        for child in node.children
    ]
    key = str(node.value)
    if node.kind == "array":
        return array(args)
    if node.kind == "conditional":
        return case((args[0], args[1]), else_=args[2])
    if node.kind == "unary":
        return _unary(key, args[0], strict_arithmetic=strict_arithmetic)
    if node.kind == "binary":
        return _binary(key, args[0], args[1], strict_arithmetic=strict_arithmetic)
    return _strict_call(key, args) if strict_arithmetic else _call(key, args)


def _strict_number(value: ColumnElement[Any]) -> ColumnElement[Any]:
    # Widen integer arithmetic before it can overflow PostgreSQL bigint.
    return func.coalesce(cast(value, Numeric()), 0)


def _strict_concat(args: list[ColumnElement[Any]]) -> ColumnElement[Any]:
    return func.concat(*(cast(arg, String()) for arg in args), type_=String())


def _unary(
    key: str, value: ColumnElement[Any], *, strict_arithmetic: bool
) -> ColumnElement[Any]:
    if key == "!":
        return not_(value)
    if strict_arithmetic:
        value = _strict_number(value)
    return -value if key == "-" else value


def _strict_call(key: str, args: list[ColumnElement[Any]]) -> ColumnElement[Any]:
    if key == "concat":
        return _strict_concat(args)
    if key == "abs":
        return func.abs(cast(args[0], Numeric()))
    return _call(key, args)


def _binary(
    key: str,
    left: ColumnElement[Any],
    right: ColumnElement[Any],
    *,
    strict_arithmetic: bool,
) -> ColumnElement[Any]:
    if key == "." or (
        key == "+" and (isinstance(left.type, String) or isinstance(right.type, String))
    ):
        return (
            _strict_concat([left, right]) if strict_arithmetic else left.concat(right)
        )
    if strict_arithmetic and key in {"+", "-", "*"}:
        left, right = _strict_number(left), _strict_number(right)
    ops: dict[str, Callable[[], ColumnElement[Any]]] = {
        "+": lambda: left + right,
        "-": lambda: left - right,
        "*": lambda: left * right,
        "/": lambda: (
            cast(left, Numeric(asdecimal=True))
            / cast(func.nullif(right, 0), Numeric(asdecimal=True))
        ),
        "%": lambda: func.mod(left, func.nullif(right, 0), type_=Numeric()),
        "??": lambda: func.coalesce(left, right),
        "&&": lambda: and_(left.is_(True), right.is_(True)),
        "||": lambda: or_(left.is_(True), right.is_(True)),
        "==": lambda: left.is_not_distinct_from(right),
        "!=": lambda: left.is_distinct_from(right),
        "<": lambda: left < right,
        "<=": lambda: left <= right,
        ">": lambda: left > right,
        ">=": lambda: left >= right,
    }
    return ops[key]()


def _call(key: str, args: list[ColumnElement[Any]]) -> ColumnElement[Any]:  # noqa: PLR0911
    simple = {
        "abs": func.abs,
        "floor": func.floor,
        "ceil": func.ceil,
        "round": func.round,
        "coalesce": func.coalesce,
    }
    if key in {"lower", "upper", "trim"}:
        return {"lower": func.lower, "upper": func.upper, "trim": func.btrim}[key](
            *args, type_=String()
        )
    if key in simple:
        if key == "round" and len(args) > 1:
            args[1] = case(
                (
                    and_(
                        args[1] >= 0,
                        args[1] <= MAX_PRECISION,
                        args[1] == func.trunc(args[1]),
                    ),
                    cast(args[1], Integer),
                ),
                else_=None,
            )
        return simple[key](*args)
    if key in {"min", "max", "concat"}:
        value = {"min": func.least, "max": func.greatest, "concat": func.concat}[key](
            *args
        )
        return case((or_(*(arg.is_(None) for arg in args)), None), else_=value)
    first = args[0]
    if key in {"left", "right"}:
        return (func.left if key == "left" else func.right)(
            first,
            case(
                (
                    and_(args[1] >= 0, args[1] == func.trunc(args[1])),
                    cast(func.least(args[1], func.length(first)), Integer),
                ),
                else_=None,
            ),
        )
    if key == "contains":
        return func.strpos(first, args[1]) > 0
    if key in {"startsWith", "endsWith"}:
        return (func.left if key == "startsWith" else func.right)(
            first, func.length(args[1])
        ) == args[1]
    if key == "length":
        return (
            func.cardinality(first)
            if isinstance(first.type, ARRAY)
            else func.length(first)
        )
    if key == "array":
        return first
    return _conversion(key, first)


def _conversion(key: str, value: ColumnElement[Any]) -> ColumnElement[Any]:
    if key == "string":
        if isinstance(value.type, Numeric):
            return func.coalesce(
                cast(
                    func.trim_scale(func.round(cast(value, Numeric), MAX_PRECISION)),
                    String(),
                ),
                "",
            )
        return func.coalesce(cast(value, String()), "")
    if key == "number":
        source = cast(value, String())
        valid = and_(
            func.length(source) <= MAX_BITS,
            func.pg_input_is_valid(source, "numeric"),
            source.regexp_match(
                r"^\s*[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]{1,3})?\s*$"
            ),
        )
        return case((valid, cast(value, Numeric())), else_=None)
    if key == "durationValue":
        return case(
            (
                and_(
                    value >= 0,
                    value <= MAX_DURATION_SECONDS,
                    value == func.trunc(value),
                ),
                cast(value, Integer),
            ),
            else_=None,
        )
    if key in {"dateValue", "datetimeValue"}:
        is_date = key == "dateValue"
        spelling = (
            r"^\d{4}-\d{2}-\d{2}$"
            if is_date
            else (
                r"^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?"
                r"(Z|[+-]\d{2}(:?\d{2})?)$"
            )
        )
        type_name = "date" if is_date else "timestamp with time zone"
        return case(
            (
                and_(
                    value.regexp_match(spelling),
                    func.pg_input_is_valid(value, type_name),
                ),
                cast(value, Date())
                if is_date
                else cast(value, DateTime(timezone=True)),
            ),
            else_=None,
        )
    return fail_value("Unsupported filter expression function")
