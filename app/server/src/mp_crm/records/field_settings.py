"""Selective settings ownership shared by factory and generated fields."""

from __future__ import annotations

from copy import deepcopy
from typing import TYPE_CHECKING

from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.records.errors import fail_definition

if TYPE_CHECKING:
    from mp_crm.records.models import FieldDefinition

EDITABLE_FIELD_PATHS = (
    "showInFeed",
    "query.filter",
    "query.sort",
    "query.search",
    "presentation.create",
    "presentation.detail",
    "presentation.compact",
    "presentation.list",
    "presentation.layoutEditor",
    "presentation.copyable",
    "presentation.inlineEditable",
)
ENVELOPE_EDITABLE_PATHS = tuple(
    path for path in EDITABLE_FIELD_PATHS if path != "presentation.inlineEditable"
)


def normalized_field_settings(source: object, field: FieldDefinition | None) -> object:
    """Omitted source defaults and their explicit unchanged values mean the same."""
    if not is_string_object(source) or field is None:
        return source
    return {
        **source,
        "type": field.type,
        "required": field.required,
        "editability": field.editability,
        "storage": field.storage,
        "archived": field.archived,
        "hidden": field.hidden,
        "api": {"read": field.api_read, "write": field.api_write},
        "config": field.config,
        "rules": field.rules,
    }


def editable_field_settings(source: dict[str, object]) -> dict[str, object]:
    """Copy only settings that the application does not structurally own."""
    result: dict[str, object] = {}
    for path in EDITABLE_FIELD_PATHS:
        owner, _, key = path.partition(".")
        if not key:
            if owner in source:
                result[owner] = deepcopy(source[owner])
            continue
        group = source.get(owner)
        if is_string_object(group) and key in group:
            projected = result.setdefault(owner, {})
            if is_string_object(projected):
                projected[key] = deepcopy(group[key])
    return result


def protected_field_settings(
    source: dict[str, object], *, allowed_paths: tuple[str, ...] = EDITABLE_FIELD_PATHS
) -> dict[str, object]:
    result = deepcopy(source)
    for path in allowed_paths:
        owner, _, key = path.partition(".")
        if not key:
            result.pop(owner, None)
            continue
        group = result.get(owner)
        if is_string_object(group):
            group.pop(key, None)
            if not group:
                result.pop(owner, None)
    return result


def preserve_editable_field_settings(
    generated: dict[str, object], source: dict[str, object]
) -> dict[str, object]:
    result = deepcopy(generated)
    for key, value in editable_field_settings(source).items():
        original = result.get(key)
        result[key] = (
            {**original, **value}
            if is_string_object(original) and is_string_object(value)
            else value
        )
    return result


def changed_property(before: object, after: object, prefix: str = "") -> str | None:
    """Name the first changed leaf, including removals, for a useful field error."""
    if before == after:
        return None
    if is_string_object(before) and is_string_object(after):
        for key in sorted(before.keys() | after.keys()):
            path = f"{prefix}.{key}" if prefix else key
            if key not in before or key not in after:
                return path
            if change := changed_property(before[key], after[key], path):
                return change
    return prefix or "definition"


def require_protected_field(
    object_key: str,
    key: str,
    before: object,
    after: object,
    *,
    allowed_paths: tuple[str, ...] = EDITABLE_FIELD_PATHS,
) -> None:
    previous = (
        protected_field_settings(before, allowed_paths=allowed_paths)
        if is_string_object(before)
        else before
    )
    proposed = (
        protected_field_settings(after, allowed_paths=allowed_paths)
        if is_string_object(after)
        else after
    )
    if change := changed_property(previous, proposed):
        fail_definition(
            f"Field '{object_key}.{key}' property '{change}' "
            "is managed by the application"
        )
