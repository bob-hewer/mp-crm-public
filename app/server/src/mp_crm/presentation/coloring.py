"""Global coloring rules use the ordinary validated, authorized record query path."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

from mp_crm.presentation.parsing import COLOR, array, field_key, mapping, text
from mp_crm.records.errors import RecordError, fail_definition
from mp_crm.records.filters import parse_filters

if TYPE_CHECKING:
    from collections.abc import Sequence

    from mp_crm.records.models import FieldDefinition, ObjectDefinition


@dataclass(frozen=True, slots=True)
class ColorRule:
    color: str
    filters: list[object]


@dataclass(frozen=True, slots=True)
class ColoringSpec:
    field: str | None = None
    rules: tuple[ColorRule, ...] = ()


def coloring_payload(spec: ColoringSpec | None) -> dict[str, object] | None:
    if spec is None:
        return None
    if spec.field is not None:
        return {"mode": "field", "field": spec.field}
    return {
        "mode": "conditions",
        "rules": [
            {"color": rule.color, "filters": rule.filters} for rule in spec.rules
        ],
    }


def parse_coloring(
    raw: object, fields: Sequence[FieldDefinition]
) -> ColoringSpec | None:
    if raw is None:
        return None
    value = mapping(raw, {"mode", "field", "rules"}, "coloring")
    if value.get("mode") == "field" and set(value) == {"mode", "field"}:
        key = field_key(value["field"])
        if not any(
            field.key == key and field.type == "enum" and not field.archived
            for field in fields
        ):
            fail_definition("Coloring requires an active enum")
        return ColoringSpec(field=key)
    if value.get("mode") != "conditions" or set(value) != {"mode", "rules"}:
        fail_definition("Invalid coloring mode")
    rules: list[ColorRule] = []
    for raw_rule in array(value["rules"], "color rules", 16):
        rule = mapping(raw_rule, {"color", "filters"}, "color rule")
        color = text(rule.get("color"), "rule color", maximum=7)
        if not COLOR.fullmatch(color):
            fail_definition("Invalid rule color")
        filters = array(rule.get("filters"), "rule filters", 20)
        if not filters:
            fail_definition("Color rules require conditions")
        rules.append(ColorRule(color.lower(), filters))
    return ColoringSpec(rules=tuple(rules))


def validate_coloring(spec: ColoringSpec | None, definition: ObjectDefinition) -> None:
    if spec is None:
        return
    for rule in spec.rules:
        try:
            parse_filters(rule.filters, definition)
        except RecordError as error:
            fail_definition(str(error))
