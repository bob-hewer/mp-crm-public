"""Source-owned calculation settings, independent of storage and transport."""

from dataclasses import dataclass
from typing import Literal

from mp_crm.calculations.errors import CalculationError
from mp_crm.calculations.expression_source import (
    ExpressionSource,
    parse_expression_source,
)
from mp_crm.calculations.expression_template import (
    ExpressionTemplate,
    expression_template,
)
from mp_crm.calculations.legacy_conditions import legacy_conditions
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.records.errors import fail_definition

FORMULA_TYPES = frozenset(
    {
        "short_text",
        "long_text",
        "email",
        "phone",
        "multi_email",
        "multi_phone",
        "integer",
        "decimal",
        "currency",
        "boolean",
        "date",
        "datetime",
        "duration",
        "string_array",
        "enum",
        "multi_enum",
    }
)
DERIVED_TYPES = frozenset({"lookup", "rollup"})
AGGREGATES = frozenset({"count", "count_distinct", "sum", "avg", "min", "max"})


@dataclass(frozen=True, slots=True)
class CalculationSpec:
    kind: str
    enabled: bool = True
    expression: str = ""
    path: str = ""
    aggregate: str = ""
    filters: tuple[object, ...] = ()
    mode: str = "sync"
    template: ExpressionTemplate | None = None
    expression_version: Literal[1, 2] = 1

    @property
    def authored_expression(self) -> ExpressionSource:
        return ExpressionSource(self.expression, self.expression_version)


MAX_EXPRESSION_LENGTH = 4096


def _derived_spec(field_type: str, config: dict[str, object]) -> CalculationSpec:
    if set(config) - {"calculation"}:
        fail_definition("Derived result type/config are inferred, not author supplied")
    raw = config.get("calculation")
    if not is_string_object(raw):
        fail_definition("Lookup/Rollup requires config.calculation")
    allowed = (
        {"path", "mode"} if field_type == "lookup" else {"path", "aggregate", "filter"}
    )
    mode = raw.get("mode", "sync")
    if not isinstance(mode, str) or mode not in {
        "sync",
        "copy_once",
        "copy_on_relation_change",
    }:
        fail_definition("Unknown lookup mode")
    path_value = raw.get("path")
    if set(raw) - allowed or not isinstance(path_value, str) or not path_value:
        fail_definition("Invalid calculation path or unknown calculation setting")
    aggregate = raw.get("aggregate", "")
    if not isinstance(aggregate, str) or (
        field_type == "rollup" and aggregate not in AGGREGATES
    ):
        fail_definition("Unknown rollup aggregate")
    condition = raw.get("filter", "")
    if is_object_array(condition):
        return CalculationSpec(
            field_type,
            path=path_value,
            aggregate=aggregate,
            filters=tuple(condition),
            mode=mode,
        )
    if not isinstance(condition, str):
        fail_definition("Rollup filter must be an array of conditions")
    return CalculationSpec(
        field_type,
        path=path_value,
        aggregate=aggregate,
        filters=legacy_conditions(condition),
        mode=mode,
    )


def calculation_spec(
    field_type: str,
    formula: object,
    config: dict[str, object],
) -> CalculationSpec | None:
    if field_type == "expression":
        if formula is not None:
            fail_definition("Expression fields cannot also declare a formula")
        return CalculationSpec("expression", template=expression_template(config))
    if field_type in DERIVED_TYPES:
        if formula is not None:
            fail_definition("Lookup/Rollup cannot also declare a formula")
        return _derived_spec(field_type, config)
    if formula is None:
        return None
    if field_type not in FORMULA_TYPES or not is_string_object(formula):
        fail_definition("Formula is not supported for this field type")
    return _formula_spec(formula)


def _formula_spec(formula: dict[str, object]) -> CalculationSpec:
    if set(formula) != {"enabled", "expression"}:
        fail_definition("Formula requires only enabled and expression")
    enabled, expression = formula["enabled"], formula["expression"]
    if not isinstance(enabled, bool):
        fail_definition("Invalid formula settings")
    try:
        source = parse_expression_source(expression)
    except CalculationError as error:
        fail_definition(str(error))
    if len(source.source) > MAX_EXPRESSION_LENGTH or (
        enabled and not source.program_source.strip()
    ):
        fail_definition("Formula expression is empty or exceeds 4096 characters")
    return CalculationSpec(
        "formula",
        enabled=enabled,
        expression=source.source,
        expression_version=source.version,
    )
