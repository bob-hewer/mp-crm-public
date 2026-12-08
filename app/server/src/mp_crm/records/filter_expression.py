"""Record-condition bindings for the bounded workflow expression language."""

from collections.abc import Mapping
from fractions import Fraction
from functools import lru_cache
from typing import TYPE_CHECKING

from mp_crm.calculations.errors import CalculationError
from mp_crm.calculations.excel import EXCEL_FUNCTIONS
from mp_crm.calculations.interpreter import Budget
from mp_crm.core.workflows.expressions import (
    dependencies,
    evaluate,
    expression,
    expression_compatible,
    infer,
)
from mp_crm.core.workflows.value_types import ValueType
from mp_crm.fields.catalogue import BIGINT_MAX, BIGINT_MIN
from mp_crm.records.condition_types import condition_types
from mp_crm.records.errors import fail_value

if TYPE_CHECKING:
    from mp_crm.calculations.ast_nodes import Expression

PREFIX = "currentRecord.values."
MAX_PATH_SEGMENTS = 2
VERSIONED_TYPES = frozenset({"integer", "short_text", "boolean"})
# With at most 96 nodes and signed 64-bit operands, even multiplying every
# operand remains below the interpreter's 4096-bit numeric budget.
VERSIONED_NODE_LIMIT = 96
_MIN_SURROGATE = 0xD800
_MAX_SURROGATE = 0xDFFF
VERSIONED_OPERATORS = {
    "binary": frozenset({"+", "-", "*", ".", "??", "==", "!=", "&&", "||"}),
    "unary": frozenset({"+", "-", "!"}),
    "call": frozenset({"abs", "concat", "coalesce"}),
}


def _validate_sql_functions(node: Expression) -> None:
    if (
        node.kind == "call"
        and node.value
        in EXCEL_FUNCTIONS.binding_arities.keys() - EXCEL_FUNCTIONS.sql_bindings
    ):
        fail_value("This Excel function is unavailable in record filter expressions")
    for child in node.children:
        _validate_sql_functions(child)


def _validate_versioned_expression(node: Expression) -> None:
    pending = [node]
    visited = 0
    while pending:
        current = pending.pop()
        visited += 1
        if visited > VERSIONED_NODE_LIMIT:
            fail_value("Version 2 filter expression exceeds its operation limit")
        # Restrict the profile to operations sharing exact browser, Python and
        # PostgreSQL semantics. Division and casts are particularly sensitive.
        if current.kind in VERSIONED_OPERATORS:
            if current.value not in VERSIONED_OPERATORS[current.kind]:
                fail_value(
                    "This operation is unavailable in version 2 filter expressions"
                )
        elif current.kind == "literal":
            value = current.value
            if isinstance(value, Fraction) and (
                value.denominator != 1 or not BIGINT_MIN <= value <= BIGINT_MAX
            ):
                fail_value("Version 2 filters require signed 64-bit integer literals")
            if isinstance(value, str) and (
                "\0" in value
                or any(_MIN_SURROGATE <= ord(char) <= _MAX_SURROGATE for char in value)
            ):
                fail_value("Version 2 filter expression contains unsupported text")
        elif current.kind not in {"reference", "conditional"}:
            fail_value("This operation is unavailable in version 2 filter expressions")
        pending.extend(current.children)


@lru_cache(maxsize=256)
def parsed(source: str, *, strict_arithmetic: bool = False) -> Expression:
    try:
        node = expression(source)
        if strict_arithmetic:
            _validate_versioned_expression(node)
        else:
            _validate_sql_functions(node)
        for ref in dependencies(node):
            parts = ref.removeprefix(PREFIX).split(".")
            if (
                not ref.startswith(PREFIX)
                or len(parts) > MAX_PATH_SEGMENTS
                or not all(
                    key.isascii() and key.isidentifier() and not key.startswith("_")
                    for key in parts
                )
            ):
                fail_value(
                    "Filter expressions allow the current record and one related field"
                )
    except CalculationError as exc:
        fail_value(str(exc))
    return node


def paths(source: str) -> tuple[str, ...]:
    return tuple(ref.removeprefix(PREFIX) for ref in dependencies(parsed(source)))


def validate(
    source: str,
    types: Mapping[str, str],
    target: str,
    *,
    membership: bool,
    strict_arithmetic: bool = False,
) -> None:
    try:
        if strict_arithmetic and (
            membership or {target, *types.values()} - VERSIONED_TYPES
        ):
            fail_value("Version 2 filters require supported scalar sources and targets")
        node = parsed(source, strict_arithmetic=strict_arithmetic)
        result = infer(
            node,
            {PREFIX + key: ValueType(kind) for key, kind in types.items()},
        )
    except CalculationError as exc:
        fail_value(str(exc))
    if not types:
        # Fail invalid constants during validation rather than in a database cast.
        try:
            evaluate(node, {}, Budget(), strict_arithmetic=strict_arithmetic)
        except CalculationError as exc:
            fail_value(str(exc))
    if membership and result.many:
        result = ValueType(result.kind)
    elif membership:
        adapter = condition_types.get(result.kind)
        if not adapter or not adapter.element_type:
            fail_value("Membership requires a collection expression")
        result = ValueType(adapter.element_type)
    if not expression_compatible(result, ValueType(target)):
        fail_value("Expression result does not match the filter field")


def result(
    source: str,
    values: Mapping[str, object],
    *,
    strict_arithmetic: bool = False,
    reject_errors: bool = False,
) -> object:
    try:
        return evaluate(
            parsed(source, strict_arithmetic=strict_arithmetic),
            {PREFIX + key: values.get(key) for key in paths(source)},
            Budget(),
            strict_arithmetic=strict_arithmetic,
            reject_zero_division=reject_errors,
        )
    except CalculationError as error:
        if reject_errors or strict_arithmetic:
            fail_value(str(error))
        # An unavailable row value is SQL NULL. Invalid syntax/types were rejected
        # when validating the plan.
        return None
