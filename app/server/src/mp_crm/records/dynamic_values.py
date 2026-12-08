"""Closed dynamic condition operands, independent of SQL and UI."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import TYPE_CHECKING, Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from mp_crm.calculations.errors import CalculationError
from mp_crm.calculations.expression_source import (
    STRICT_EXPRESSION_VERSION,
    parse_expression_source,
)
from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.records.condition_types import condition_types
from mp_crm.records.errors import fail_value
from mp_crm.records.filter_expression import PREFIX, parsed, paths

if TYPE_CHECKING:
    from mp_crm.records.models import FieldDefinition

CONTEXT_TYPES = {
    "current_year": "year",
    "current_date": "date",
    "current_datetime": "datetime",
    "current_user": "relation",
    "current_record": "relation",
}
_PATH = re.compile(r"^[a-z][A-Za-z0-9]*(?:\.[a-z][A-Za-z0-9]*)?$")


@dataclass(frozen=True, slots=True)
class DynamicOperand:
    context: str | None = None
    path: str | None = None
    object_key: str | None = None
    owner: bool = False
    time_zone: str = "UTC"
    expression: str | None = None
    expression_version: Literal[1, 2] = 1

    @property
    def strict_arithmetic(self) -> bool:
        return self.expression_version == STRICT_EXPRESSION_VERSION

    @property
    def paths(self) -> tuple[str, ...]:
        if self.expression is not None:
            return paths(self.expression)
        return (self.path,) if self.path else ()

    @property
    def source_key(self) -> str | None:
        if self.path is None:
            return None
        if self.owner:
            return f"owner:{self.path}"
        return f"{self.object_key}:{self.path}" if self.object_key else self.path


def expression_operand(
    raw: dict[str, object], *, preserve_expression: bool = False
) -> DynamicOperand:
    if set(raw) != {"$expr"}:
        fail_value("Invalid filter expression")
    try:
        payload = parse_expression_source(raw["$expr"])
    except CalculationError as error:
        fail_value(str(error))

    source = payload.program_source
    node = parsed(source, strict_arithmetic=payload.strict_arithmetic)
    if (
        node.kind == "reference"
        and not payload.strict_arithmetic
        and not preserve_expression
    ):
        return DynamicOperand(path=str(node.value).removeprefix(PREFIX))
    return DynamicOperand(expression=source, expression_version=payload.version)


def dynamic_operand(raw: object, *, allow_owner: bool = False) -> DynamicOperand | None:
    if not is_string_object(raw):
        return None
    if "$expr" in raw:
        return expression_operand(raw)
    if "$context" in raw:
        context = raw["$context"]
        if not isinstance(context, str) or context not in CONTEXT_TYPES:
            fail_value("Unknown dynamic context")
        if set(raw) - {"$context", "timeZone"}:
            fail_value("Invalid dynamic context keys")
        zone = raw.get("timeZone", "UTC")
        if not isinstance(zone, str):
            fail_value("Invalid dynamic timezone")
        try:
            ZoneInfo(zone)
        except ZoneInfoNotFoundError, ValueError:
            fail_value("Invalid dynamic timezone")
        return DynamicOperand(context=context, time_zone=zone)
    if "$field" not in raw:
        return None
    path = raw["$field"]
    object_key = raw.get("$object")
    owner = raw.get("$scope") == "owner"
    if (
        not isinstance(path, str)
        or not _PATH.fullmatch(path)
        or set(raw) - {"$field", "$object", "$scope"}
        or raw.get("$scope", "record") not in ("record", "owner")
        or (owner and (not allow_owner or "." in path or object_key is not None))
        or (object_key is not None and not isinstance(object_key, str))
        or (object_key is not None and "." not in path)
    ):
        fail_value("Dynamic fields allow the current record and one related level")
    return DynamicOperand(path=path, object_key=object_key, owner=owner)


def compatible_value_types(target: str, source: str) -> bool:
    return condition_types.compatible(target, source)


def require_compatible(target: FieldDefinition, source_type: str) -> None:
    if not compatible_value_types(target.value_type, source_type):
        fail_value("Incompatible dynamic condition value")
