"""Bind row columns or authorized source expressions to the predicate program."""

from collections.abc import Callable
from operator import invert

from sqlalchemy import case, func
from sqlalchemy.sql.elements import ColumnElement

from mp_crm.records.predicate_program import (
    VALUE_PROGRAMS,
    Atom,
    Primitive,
    run_predicate,
)


def scalar_predicate(
    operator: str,
    left: ColumnElement[object],
    right: ColumnElement[object],
    membership: Callable[[], ColumnElement[bool]],
) -> ColumnElement[bool]:
    def read(instruction: Atom) -> ColumnElement[bool]:  # noqa: PLR0911
        if instruction == "left_null":
            return left.is_(None)
        if instruction == "right_null":
            return right.is_(None)
        if instruction == "member":
            return membership()
        if instruction == "equal":
            return left == right
        if instruction == "less":
            return left < right
        if instruction == "greater":
            return left > right
        text = func.casefold(left.collate("pg_unicode_fast"))
        fragment = func.casefold(right.collate("pg_unicode_fast"))
        if instruction == "prefix":
            return func.left(text, func.length(fragment)) == fragment
        if instruction == "suffix":
            return func.right(text, func.length(fragment)) == fragment
        return func.strpos(text, fragment) > 0

    return run_predicate(operator, lambda op: _compile(op, read), invert)


def _compile(
    instruction: Primitive, read: Callable[[Atom], ColumnElement[bool]]
) -> ColumnElement[bool]:
    # Lower the same decision program used for native operands. PostgreSQL
    # comparisons and string functions are already strict in both operands:
    # elide redundant NULL branches so an indexed predicate remains sargable.
    *guards, (_, result) = VALUE_PROGRAMS[instruction]
    expression = read(result)
    strict = result in {"equal", "less", "greater", "contains", "prefix", "suffix"}
    for guard, branch in reversed(guards):
        if strict and guard in {"left_null", "right_null"} and branch == "unknown":
            continue
        expression = case(
            (read(guard), None if branch == "unknown" else read(branch)),
            else_=expression,
        )
        strict = False
    return expression
