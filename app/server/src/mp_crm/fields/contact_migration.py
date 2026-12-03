"""The release-owned, exact-key conversion policy (never an authoring shortcut)."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, cast

from mp_crm.fields.catalogue import ARRAY_TYPES, CONTACT_TYPES
from mp_crm.records.codec import decode, encode
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import RecordError

if TYPE_CHECKING:
    from collections.abc import Sequence
    from uuid import UUID

    from mp_crm.records.models import FieldDefinition, ObjectDefinition, ScalarValue

CONTACT_KEY_TYPES = {
    "email": "email",
    "phone": "phone",
    "phoneNumber": "phone",
    "emails": "multi_email",
    "phones": "multi_phone",
    "phoneNumbers": "multi_phone",
}
LEGACY_CONTACT_TYPES = frozenset({"short_text", "long_text", "string_array"})


@dataclass(frozen=True, slots=True)
class ContactUpgrade:
    definitions: tuple[ObjectDefinition, ...]
    field_ids: frozenset[UUID]
    skipped: tuple[tuple[ObjectDefinition, FieldDefinition, str], ...]


def is_contact_conversion(before: FieldDefinition, after: FieldDefinition) -> bool:
    return (
        before.key == after.key
        and before.id == after.id
        and before.type in LEGACY_CONTACT_TYPES
        and CONTACT_KEY_TYPES.get(before.key) == after.type
        and not before.computed
        and not after.computed
        and (before.type != "string_array" or after.type in ARRAY_TYPES)
    )


def is_contact_projection(before: FieldDefinition, after: FieldDefinition) -> bool:
    """Only an unchanged Lookup's inferred shape may follow an owned conversion."""
    return (
        before.id == after.id
        and before.key == after.key
        and before.type == after.type == "lookup"
        and before.computed
        and after.computed
        and before.calculation == after.calculation
        and before.value_type in LEGACY_CONTACT_TYPES
        and after.value_type in CONTACT_TYPES
        and (before.value_type != "string_array" or after.value_type in ARRAY_TYPES)
    )


def migration_input(field: FieldDefinition, value: object) -> object:
    if field.type not in {"multi_email", "multi_phone"} or not isinstance(value, str):
        return value
    # Spaces are significant inside a formatted phone number. Only explicit
    # separators split a former scalar collection. Empty means an empty array.
    return [item.strip() for item in re.split(r"[;,\r\n]+", value) if item.strip()]


def migrated_value(
    field: FieldDefinition, value: object, country: str | None
) -> tuple[ScalarValue, bool]:
    effective = (
        replace(field, config={**field.config, "defaultCountry": country})
        if (
            field.type in {"phone", "multi_phone"}
            and not field.config.get("defaultCountry")
        )
        else field
    )
    try:
        return decode(
            effective, migration_input(field, encode(cast("ScalarValue", value)))
        ), True
    except RecordError:
        # A former scalar becomes one raw array element when parsing failed, so
        # even its separators/spacing survive for manual correction.
        if field.type in {"multi_email", "multi_phone"}:
            if isinstance(value, str):
                return (value,), False
            if isinstance(value, (list, tuple)):
                return tuple(cast("Sequence[str]", value)), False
            return (), False
        return cast("ScalarValue", value), False


def migration_failure_reason(
    field: FieldDefinition, value: object, country: str | None
) -> str:
    """Explain a failed conversion without changing the owner's field constraints."""
    syntax_field = replace(
        field,
        config={
            key: value
            for key, value in field.config.items()
            if key not in {"minLength", "maxLength", "minItems", "maxItems"}
        },
    )
    _, syntax_valid = migrated_value(syntax_field, value, country)
    return "normalization_constraint" if syntax_valid else "invalid_format"


def _unsupported_reason(
    definition: ObjectDefinition, field: FieldDefinition, target: str
) -> str | None:
    if field.computed:
        return "computed_field_requires_review"
    if field.type == "string_array" and target not in ARRAY_TYPES:
        return "array_cannot_become_single_contact"
    if target in ARRAY_TYPES and (
        field.key == definition.title_field
        or any(field.key in index.fields for index in definition.indexes)
    ):
        return "collection_conflicts_with_title_or_index"
    return None


def _converted_document(
    field: FieldDefinition, raw: dict[str, object], target: str, country: str | None
) -> dict[str, object] | None:
    config = {
        key: value
        for key, value in field.config.items()
        if key in {"minLength", "maxLength", "minItems", "maxItems"}
    }
    result = {**raw, "type": target, "config": config}
    if field.has_default:
        candidate = replace(field, type=target, config=config)
        normalized, valid = migrated_value(candidate, field.default, country)
        if not valid:
            return None
        result["defaultValue"] = encode(normalized)
    return result


def contact_upgrade(
    existing: Sequence[ObjectDefinition],
    proposed: Sequence[ObjectDefinition],
    country: str | None,
) -> ContactUpgrade:
    installed = {item.key: item for item in existing}
    converted: set[UUID] = set()
    skipped: list[tuple[ObjectDefinition, FieldDefinition, str]] = []
    result: list[ObjectDefinition] = []
    for definition in proposed:
        original = installed.get(definition.key)
        if original is None:
            result.append(definition)
            continue
        document = cast("dict[str, object]", json.loads(definition.snapshot))
        fields = cast("dict[str, dict[str, object]]", document["fields"])
        changed = False
        for field in original.fields:
            # Account email is owned by identity/factory reconciliation, not the
            # ordinary record field catalogue. Its own stricter codec stays intact.
            if original.key == "User" and field.key == "email":
                continue
            target = CONTACT_KEY_TYPES.get(field.key)
            if target is None or field.type not in LEGACY_CONTACT_TYPES:
                continue
            reason = _unsupported_reason(original, field, target)
            if reason:
                skipped.append((original, field, reason))
                continue
            raw = _converted_document(field, fields[field.key], target, country)
            if raw is None:
                skipped.append((original, field, "invalid_default_requires_review"))
                continue
            fields[field.key] = raw
            converted.add(field.id)
            changed = True
        result.append(parse_definition(document) if changed else definition)
    return ContactUpgrade(tuple(result), frozenset(converted), tuple(skipped))
