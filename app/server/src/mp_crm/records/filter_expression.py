"""Record-condition bindings for the bounded workflow expression language."""

from collections.abc import Mapping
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
from mp_crm.records.condition_types import condition_types
from mp_crm.records.errors import fail_value

if TYPE_CHECKING:
    from mp_crm.calculations.ast_nodes import Expression

PREFIX = "currentRecord.values."
MAX_PATH_SEGMENTS = 2


def _validate_sql_functions(node: Expression) -> None:
    if (
        node.kind == "call"
        and node.value
        in EXCEL_FUNCTIONS.binding_arities.keys() - EXCEL_FUNCTIONS.sql_bindings
    ):
        fail_value("This Excel function is unavailable in record filter expressions")
    for child in node.children:
        _validate_sql_functions(child)


@lru_cache(maxsize=256)
def parsed(source: str) -> Expression:
    try:
        node = expression(source)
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
    source: str, types: Mapping[str, str], target: str, *, membership: bool
) -> None:
    try:
        result = infer(
            parsed(source),
            {PREFIX + key: ValueType(kind) for key, kind in types.items()},
        )
    except CalculationError as exc:
        fail_value(str(exc))
    if not types:
        # Fail invalid constants during validation rather than in a database cast.
        try:
            evaluate(parsed(source), {}, Budget())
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


def result(source: str, values: Mapping[str, object]) -> object:
    try:
        return evaluate(
            parsed(source),
            {PREFIX + key: values.get(key) for key in paths(source)},
            Budget(),
        )
    except CalculationError:
        # An unavailable row value is SQL NULL. Invalid syntax/types were rejected
        # when validating the plan.
        return None
