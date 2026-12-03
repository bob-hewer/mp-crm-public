"""Ordered field option rules use the canonical filter language and stable keys."""

from __future__ import annotations

from typing import TYPE_CHECKING

from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.records.errors import fail_definition

if TYPE_CHECKING:
    from mp_crm.records.models import FieldDefinition

MAX_OPTION_RULES = 20
MAX_RULE_OPTIONS = 500


def needs_resolver(field: FieldDefinition) -> bool:
    return field.type in {
        "enum",
        "multi_enum",
        "short_text",
        "long_text",
        "url",
        "string_array",
    } and (
        "optionRules" in field.config
        or "optionSource" in field.config
        or field.config.get("pipelineRole") == "status"
        or (
            field.type in {"short_text", "long_text", "url", "string_array"}
            and "options" in field.config
        )
    )


def normalize_option_rules(raw: object) -> list[dict[str, object]]:
    """Validate the transport shape without importing the metadata/codec cycle."""
    if not is_object_array(raw) or len(raw) > MAX_OPTION_RULES:
        fail_definition("optionRules must contain at most 20 rules")
    result: list[dict[str, object]] = []
    for item in raw:
        if not is_string_object(item) or set(item) - {
            "conditions",
            "optionKeys",
            "input",
        }:
            fail_definition("Invalid option rule properties")
        conditions, keys = item.get("conditions"), item.get("optionKeys")
        selected = item.get("input", "current")
        if not is_object_array(conditions) or not all(
            is_string_object(condition) for condition in conditions
        ):
            fail_definition("Option rule conditions must be filters")
        if (
            not is_object_array(keys)
            or len(keys) > MAX_RULE_OPTIONS
            or any(not isinstance(key, str) or not key for key in keys)
            or len({str(key) for key in keys}) != len(keys)
        ):
            fail_definition("optionKeys must contain at most 500 unique keys")
        if not isinstance(selected, str) or selected not in {"current", "persisted"}:
            fail_definition("Option rule input must be current or persisted")
        result.append({"conditions": conditions, "optionKeys": keys, "input": selected})
    return result
