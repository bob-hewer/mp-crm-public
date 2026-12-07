"""Wire schemas derived from field metadata; not a second validation definition."""

from __future__ import annotations

from copy import deepcopy
from typing import TYPE_CHECKING

from mp_crm.calculations.field_value import value_field
from mp_crm.fields.catalogue import (
    ARRAY_TYPES,
    BIGINT_MAX,
    BIGINT_MIN,
    DURATION_MAX_SECONDS,
    MAX_ARRAY_ITEMS,
    SHORT_TEXT_LIMIT,
)
from mp_crm.fields.configuration import option_keys
from mp_crm.fields.contact_values import PHONE_PATTERN
from mp_crm.records.codec import decode, encode

if TYPE_CHECKING:
    from mp_crm.records.models import FieldDefinition


def _integer_schema(field: FieldDefinition) -> dict[str, object]:
    lower, upper = (
        (0, DURATION_MAX_SECONDS)
        if field.type == "duration"
        else (BIGINT_MIN, BIGINT_MAX)
    )
    schema: dict[str, object] = {
        "type": "integer",
        "minimum": field.config.get("min", lower),
        "maximum": field.config.get("max", upper),
    }
    if field.type == "duration":
        schema["x-unit"] = "seconds"
    return schema


def _decimal_schema(field: FieldDefinition) -> dict[str, object]:
    # Decimal is a JSON string; bounds use explicit vendor extensions.
    schema: dict[str, object] = {"type": "string", "x-exact-decimal": True}
    for key in ("min", "max", "precision", "currency", "format"):
        if key in field.config:
            schema["x-" + key] = field.config[key]
    if field.type == "currency":
        schema["pattern"] = r"^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$"
    return schema


def _array_schema(field: FieldDefinition) -> dict[str, object]:
    item: dict[str, object] = {"type": "string"}
    schema: dict[str, object] = {
        "type": "array",
        "items": item,
        "minItems": field.config.get("minItems", 0),
        "maxItems": field.config.get("maxItems", MAX_ARRAY_ITEMS),
    }
    if field.type == "multi_enum":
        item["enum"] = list(option_keys(field.config))
        schema["uniqueItems"] = True
    elif field.type == "multi_url":
        item.update(format="uri", pattern=r"^https?://")
    elif field.type == "multi_email":
        item.update(format="email")
    elif field.type == "multi_phone":
        item.update(pattern=PHONE_PATTERN)
    return schema


def _text_schema(field: FieldDefinition) -> dict[str, object]:
    schema: dict[str, object] = {"type": "string"}
    if field.type in {"date", "datetime"}:
        schema["format"] = "date" if field.type == "date" else "date-time"
    elif field.type == "uuid":
        schema["format"] = "uuid"
    elif field.type == "enum":
        schema["enum"] = list(option_keys(field.config))
    elif field.type == "url":
        schema.update(format="uri", pattern=r"^https?://")
    elif field.type == "email":
        schema["format"] = "email"
    elif field.type == "phone":
        schema["pattern"] = PHONE_PATTERN
    if field.type in {"short_text", "auto_number"}:
        schema["maxLength"] = SHORT_TEXT_LIMIT
    for key in ("minLength", "maxLength"):
        if key in field.config:
            schema[key] = field.config[key]
    return schema


def _value_schema(field: FieldDefinition) -> dict[str, object]:
    structured: dict[str, dict[str, object]] = {
        "image": {
            "type": "object",
            "required": ["original", "crop", "variants"],
            "x-content-format": "record-image",
        },
        "rich_text": {
            "type": "object",
            "properties": {"type": {"const": "doc"}, "content": {"type": "array"}},
            "required": ["type"],
            "x-content-format": "tiptap-json",
        },
    }
    if field.type in structured:
        return structured[field.type]
    if field.type == "boolean":
        return {"type": "boolean"}
    if field.type in {"integer", "duration"}:
        return _integer_schema(field)
    if field.type in {"decimal", "currency"}:
        return _decimal_schema(field)
    if field.type in ARRAY_TYPES:
        return _array_schema(field)
    return _text_schema(field)


def field_schema(field: FieldDefinition) -> dict[str, object]:
    read_only = not field.potentially_editable
    field = value_field(field)
    schema: dict[str, object] = {"x-field-type": field.type, **_value_schema(field)}
    if (
        (not field.required or "required" in field.rules)
        and field.type not in ARRAY_TYPES
        and not (field.type == "boolean" and field.config.get("nullable") is False)
    ):
        schema = {"anyOf": [schema, {"type": "null"}]}
    if read_only:
        schema["readOnly"] = True
    if field.has_default:
        schema["default"] = encode(decode(field, field.default))
    return deepcopy(schema)
