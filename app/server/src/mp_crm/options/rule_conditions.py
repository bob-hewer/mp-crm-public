"""Bind option rule predicates after the complete object definition is compiled."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Literal

from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.fields.configuration import option_keys
from mp_crm.options.rules import normalize_option_rules
from mp_crm.records.errors import ValueValidationError, fail_definition
from mp_crm.records.filters import FilterNode, parse_filters

if TYPE_CHECKING:
    from mp_crm.records.models import ObjectDefinition


@dataclass(frozen=True, slots=True)
class OptionRule:
    conditions: tuple[dict[str, object], ...]
    parsed: tuple[FilterNode, ...]
    option_keys: frozenset[str]
    input: Literal["current", "persisted"]


def option_rules(raw: object, definition: ObjectDefinition) -> tuple[OptionRule, ...]:
    result: list[OptionRule] = []
    for item in normalize_option_rules(raw):
        conditions, keys = item["conditions"], item["optionKeys"]
        if not is_object_array(conditions) or not is_object_array(keys):
            raise AssertionError
        result.append(
            OptionRule(
                tuple(value for value in conditions if is_string_object(value)),
                parse_filters(conditions, definition),
                frozenset(str(key) for key in keys),
                "persisted" if item["input"] == "persisted" else "current",
            )
        )
    return tuple(result)


def validate_option_rules(definition: ObjectDefinition) -> None:
    for field in definition.fields:
        if "optionRules" not in field.config:
            continue
        try:
            rules = option_rules(field.config["optionRules"], definition)
        except ValueValidationError as error:
            fail_definition(str(error))
        known = set(option_keys(field.config))
        for rule in rules:
            if not rule.option_keys <= known:
                fail_definition(
                    f"Option rule for '{field.key}' references unknown keys"
                )
