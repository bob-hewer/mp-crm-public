"""One-time decoding of the historical visual rollup predicate grammar.

The output uses the record condition contract; formulas never evaluate filters.
"""

from __future__ import annotations

from decimal import Decimal, localcontext
from fractions import Fraction
from typing import TYPE_CHECKING

from mp_crm.calculations.errors import CalculationError
from mp_crm.calculations.parser import parse

if TYPE_CHECKING:
    from mp_crm.calculations.ast_nodes import Expression

TEXT_CALL_ARITY = 2

OPERATORS = {"==": "eq", "!=": "ne", "<": "lt", "<=": "lte", ">": "gt", ">=": "gte"}


def legacy_conditions(source: str) -> tuple[object, ...]:
    if not source.strip():
        return ()
    statements = parse(source).statements
    if (
        len(statements) != 1
        or statements[0].kind not in {"expression", "return"}
        or statements[0].expression is None
    ):
        message = "Translate the saved rollup program to structured conditions"
        raise CalculationError(message)
    return (_condition(statements[0].expression),)


def _condition(node: Expression) -> dict[str, object]:
    if node.kind == "binary" and node.value in {"&&", "||"}:
        return {
            "logic": "and" if node.value == "&&" else "or",
            "filters": [_condition(child) for child in node.children],
        }
    if (
        node.kind == "binary"
        and isinstance(node.value, str)
        and node.value in OPERATORS
    ):
        left, right = node.children
        if left.kind != "reference" or not isinstance(left.value, str):
            message = "Rollup condition requires a field on the left"
            raise CalculationError(message)
        value = _value(right)
        op = OPERATORS[node.value]
        if value is None:
            if op not in {"eq", "ne"}:
                message = "Null supports only equality predicates"
                raise CalculationError(message)
            return {
                "field": left.value,
                "op": "is_null" if op == "eq" else "is_not_null",
            }
        return {"field": left.value, "op": op, "value": value}
    negated = node.kind == "unary" and node.value == "!"
    call = node.children[0] if negated else node
    if (
        call.kind == "call"
        and call.value in {"contains", "startsWith", "endsWith"}
        and len(call.children) == TEXT_CALL_ARITY
    ):
        left, right = call.children
        if left.kind == "reference" and isinstance(left.value, str):
            return {
                "field": left.value,
                "op": ("not_" if negated else "")
                + {
                    "contains": "contains",
                    "startsWith": "starts_with",
                    "endsWith": "ends_with",
                }[str(call.value)],
                "value": _value(right),
            }
    message = "Translate the saved rollup expression to supported conditions"
    raise CalculationError(message)


def _value(node: Expression) -> object:
    if node.kind == "reference" and isinstance(node.value, str):
        return {"$field": node.value, "$scope": "record"}
    if node.kind == "literal":
        value = node.value
        return _number(value) if isinstance(value, Fraction) else value
    if node.kind == "unary" and node.value == "-":
        child = node.children[0]
        if child.kind == "literal" and isinstance(child.value, Fraction):
            value = -child.value
            return _number(value)
    if node.kind == "array":
        return [_value(child) for child in node.children]
    if (
        node.kind == "call"
        and node.value in {"dateValue", "datetimeValue", "durationValue"}
        and len(node.children) == 1
    ):
        return _value(node.children[0])
    message = "Rollup operands must be constants or field substitutions"
    raise CalculationError(message)


def _number(value: Fraction) -> int | str:
    if value.denominator == 1:
        return value.numerator
    with localcontext() as context:
        context.prec = len(str(abs(value.numerator))) + len(str(value.denominator)) + 2
        return format(Decimal(value.numerator) / Decimal(value.denominator), "f")
