"""Readable record fields across physical values and server-owned audit envelopes."""

from __future__ import annotations

import json
from copy import deepcopy
from functools import lru_cache
from typing import TYPE_CHECKING, cast
from uuid import UUID, uuid5

from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.records.errors import fail_definition, value_error
from mp_crm.records.field_settings import (
    ENVELOPE_EDITABLE_PATHS,
    changed_property,
    protected_field_settings,
)
from mp_crm.records.immutable_values import freeze_native
from mp_crm.records.models import FieldDefinition

if TYPE_CHECKING:
    from mp_crm.records.models import ObjectDefinition, RecordResult, ScalarValue

RECORD_ID_FIELD = "recordId"
ENVELOPE_KEYS = (RECORD_ID_FIELD, "createdAt", "createdBy", "updatedAt", "updatedBy")
AUTHOR_KEYS = frozenset({"createdBy", "updatedBy"})
UUID_ENVELOPE_KEYS = AUTHOR_KEYS | {RECORD_ID_FIELD}
AUTHOR_FILTER_OPERATORS = ("eq", "ne", "in", "not_in", "is_null", "is_not_null")
_PRESENTATION = (
    "create",
    "detail",
    "compact",
    "list",
    "layoutEditor",
    "copyable",
    "inlineEditable",
)


def is_envelope_source(key: str, source: object) -> bool:
    """Legacy author-named fields keep their explicitly declared ordinary storage."""
    return key in ENVELOPE_KEYS and (
        key not in AUTHOR_KEYS
        or (is_string_object(source) and source.get("storage") == "envelope")
    )


def envelope_field_sources() -> dict[str, dict[str, object]]:
    """Canonical authoring defaults; omission in an installed source means these."""
    return {
        key: {
            "type": "short_text" if key in UUID_ENVELOPE_KEYS else "datetime",
            "required": False,
            "storage": "envelope",
            "editability": "read_only",
            "archived": False,
            "hidden": False,
            "showInFeed": False,
            "config": {"referenceTarget": "User"} if key in AUTHOR_KEYS else {},
            "api": {"read": True, "write": False},
            "query": {"filter": True, "sort": True, "search": False},
            "presentation": {
                **dict.fromkeys(_PRESENTATION, True),
                "inlineEditable": False,
                "copyable": key not in AUTHOR_KEYS,
            },
        }
        for key in ENVELOPE_KEYS
    }


def validate_envelope_source(key: str, raw: object) -> dict[str, object]:
    """Accept presentation/query/feed changes, never a different storage or writer."""
    if not is_string_object(raw):
        fail_definition(f"Field '{key}' must be an object")
    if raw.get("storage") != "envelope":
        fail_definition(f"Field '{key}' requires the server-managed envelope storage")
    default = envelope_field_sources()[key]
    result = deepcopy(default)
    for name, value in raw.items():
        original = default.get(name)
        if is_string_object(value) and is_string_object(original):
            result[name] = {**original, **value}
        else:
            result[name] = deepcopy(value)
    _validate_flags(key, "query", result.get("query"), default["query"])
    _validate_flags(key, "api", result.get("api"), default["api"])
    _validate_flags(
        key, "presentation", result.get("presentation"), default["presentation"]
    )
    for flag in ("required", "archived", "hidden", "showInFeed"):
        if type(result[flag]) is not bool:
            fail_definition(f"Field '{key}' property '{flag}' must be boolean")
    if change := changed_property(
        protected_field_settings(default, allowed_paths=ENVELOPE_EDITABLE_PATHS),
        protected_field_settings(result, allowed_paths=ENVELOPE_EDITABLE_PATHS),
    ):
        fail_definition(
            f"Field '{key}' property '{change}' is managed by the application"
        )
    query = cast("dict[str, bool]", result["query"])
    if query["search"] and key not in AUTHOR_KEYS:
        fail_definition(f"Field '{key}' does not support query.search")
    return result


def _validate_flags(key: str, name: str, flags: object, baseline: object) -> None:
    if not is_string_object(flags) or not is_string_object(baseline):
        fail_definition(f"Field '{key}' property '{name}' must be an object")
    for flag, value in flags.items():
        if flag not in baseline or type(value) is not bool:
            fail_definition(f"Field '{key}' property '{name}.{flag}' must be boolean")


def _envelope_fields(object_id: UUID, snapshot: str) -> tuple[FieldDefinition, ...]:
    document = json.loads(snapshot)
    raw_fields = document.get("fields") if is_string_object(document) else None
    sources = envelope_field_sources()
    if is_string_object(raw_fields):
        for key in ENVELOPE_KEYS:
            if key not in raw_fields:
                continue
            if is_envelope_source(key, raw_fields[key]):
                sources[key] = validate_envelope_source(key, raw_fields[key])
            else:
                del sources[key]
    fields: list[FieldDefinition] = []
    for key, source in sources.items():
        query = cast("dict[str, bool]", source["query"])
        presentation = cast("dict[str, bool]", source["presentation"])
        fields.append(
            FieldDefinition(
                uuid5(object_id, f"envelope:{key}"),
                key,
                str(source["type"]),
                required=False,
                has_default=False,
                default=None,
                editability="read_only",
                storage="envelope",
                api_write=False,
                inline_editable=False,
                config=cast("dict[str, object]", source["config"]),
                query_filter=query["filter"],
                query_sort=query["sort"],
                query_search=query["search"],
                presentation_create=presentation["create"],
                presentation_detail=presentation["detail"],
                presentation_compact=presentation["compact"],
                presentation_list=presentation["list"],
                presentation_layout_editor=presentation["layoutEditor"],
                copyable=presentation["copyable"],
                show_in_feed=bool(source["showInFeed"]),
            )
        )
    return freeze_native(tuple(fields))


# Only immutable descriptors from exact source and object identity are retained.
_cached_envelope_fields = lru_cache(maxsize=256)(_envelope_fields)
_MAX_CACHED_SOURCE_CHARACTERS = 262_144


def readable_fields(definition: ObjectDefinition) -> tuple[FieldDefinition, ...]:
    build = (
        _cached_envelope_fields
        if len(definition.snapshot) <= _MAX_CACHED_SOURCE_CHARACTERS
        else _envelope_fields
    )
    physical = {field.key for field in definition.fields}
    return definition.fields + tuple(
        field
        for field in build(definition.id, definition.snapshot)
        if field.key not in physical
    )


def readable_field(definition: ObjectDefinition, key: str) -> FieldDefinition:
    for field in readable_fields(definition):
        if field.key == key:
            return field
    message = f"Unknown field '{key}' for object '{definition.key}'"
    raise value_error(message)


def record_envelope_value(record: RecordResult, key: str) -> ScalarValue:
    if key in record.hidden_envelope_fields:
        return None
    if key == RECORD_ID_FIELD:
        return str(record.draft_record_id or record.id)
    if key == "createdAt":
        return record.created_at
    if key == "updatedAt":
        return record.updated_at
    if key in AUTHOR_KEYS:
        author = record.created_by if key == "createdBy" else record.updated_by
        return None if author is None else str(author)
    return None


def record_field_value(record: RecordResult, key: str) -> ScalarValue:
    if key in record.values:
        return record.values[key]
    return record_envelope_value(record, key)


def record_field_values(
    record: RecordResult, definition: ObjectDefinition
) -> dict[str, ScalarValue]:
    declared = {field.key for field in definition.fields}
    return {
        **{
            key: record_envelope_value(record, key)
            for key in ENVELOPE_KEYS
            if key not in declared and key not in record.hidden_envelope_fields
        },
        **record.values,
    }


def payload_field_values(payload: dict[str, object]) -> dict[str, object]:
    values = payload.get("values")
    return {
        **{key: payload[key] for key in ENVELOPE_KEYS if key in payload},
        **(values if is_string_object(values) else {}),
    }


def workflow_field_path(root: str, field: FieldDefinition) -> str:
    return (
        f"{root}.{field.key}"
        if field.storage == "envelope"
        else f"{root}.values.{field.key}"
    )
