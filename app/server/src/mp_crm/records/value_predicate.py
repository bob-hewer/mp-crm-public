"""Native-value primitives for the portable predicate evaluator."""

from __future__ import annotations

from datetime import date
from decimal import Decimal
from fractions import Fraction
from typing import cast

from mp_crm.records.predicate_program import (
    MEMBERSHIP,
    VALUE_PROGRAMS,
    Atom,
    Primitive,
    run_predicate,
    value_program,
)


def _less(left: object, right: object) -> bool | None:
    if isinstance(left, str) and isinstance(right, str):
        return left < right
    if isinstance(left, (int, float, Decimal, Fraction)) and isinstance(
        right, (int, float, Decimal, Fraction)
    ):
        return left < right
    if isinstance(left, date) and isinstance(right, date):
        return left < right
    return None


def _collection_atom(atom: Atom, left: object, right: object) -> bool:
    collection = cast("tuple[object, ...]", right) if isinstance(right, tuple) else ()
    if atom == "empty":
        return not collection
    return (None if atom == "has_null" else left) in collection


def value_truth(operator: str, left: object, right: object) -> bool | None:
    def read(atom: Atom) -> bool | None:  # noqa: PLR0911 - typed operand instructions.
        match atom:
            case "left_null":
                return left is None
            case "right_null":
                return right is None
            case "empty" | "member" | "has_null":
                return _collection_atom(atom, left, right)
            case "equal":
                return left == right
            case "less":
                return _less(left, right)
            case "greater":
                return _less(right, left)
            case _:
                if not isinstance(left, str) or not isinstance(right, str):
                    return None
                haystack, needle = left.casefold(), right.casefold()
                return {
                    "prefix": haystack.startswith,
                    "suffix": haystack.endswith,
                    "contains": haystack.__contains__,
                }[atom](needle)

    def primitive(instruction: Primitive) -> bool | None:
        branches = (
            MEMBERSHIP if instruction == "member" else VALUE_PROGRAMS[instruction]
        )
        return value_program(branches, read)

    return run_predicate(
        operator, primitive, lambda truth: None if truth is None else not truth
    )


def value_matches(operator: str, left: object, right: object) -> bool:
    return value_truth(operator, left, right) is True
