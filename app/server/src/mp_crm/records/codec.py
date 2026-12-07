"""Typed value validation and JSON-safe conversion."""

from dataclasses import replace
from datetime import UTC, date, datetime
from decimal import Decimal

from mp_crm.calculations.field_value import value_field
from mp_crm.fields.array_values import array
from mp_crm.fields.catalogue import ARRAY_TYPES
from mp_crm.fields.contact_values import email, phone
from mp_crm.fields.generated import decode_record_uuid
from mp_crm.fields.image import image_value
from mp_crm.fields.numeric_values import decimal, duration, integer
from mp_crm.fields.rich_text import rich_text
from mp_crm.fields.text_values import enum, text, url
from mp_crm.records.errors import fail_rule
from mp_crm.records.models import FieldDefinition, ScalarValue


def decode(field: FieldDefinition, value: object) -> ScalarValue:
    """Validate one JSON-compatible input without lossy coercion."""
    field = value_field(field)
    if "required" in field.rules:
        field = replace(field, required=False)
    if field.type in ARRAY_TYPES and value is None:
        value = []
    preserve_empty = (
        field.type == "long_text" and field.config.get("preserveEmpty") is True
    )
    if value is None or (value == "" and (field.required or not preserve_empty)):
        return _null(field)
    typed_decoders = {
        "short_text": text,
        "uuid": decode_record_uuid,
        "auto_number": text,
        "long_text": text,
        "rich_text": rich_text,
        "image": image_value,
        "attachments": array,
        "url": url,
        "email": email,
        "phone": phone,
        "multi_email": array,
        "multi_phone": array,
        "enum": enum,
        "integer": integer,
        "duration": duration,
        "decimal": decimal,
        "currency": decimal,
        "string_array": array,
        "multi_enum": array,
        "multi_url": array,
    }
    if field.type in typed_decoders:
        return typed_decoders[field.type](field, value)
    decoder = _DECODERS.get(field.type)
    if decoder is None:
        message = "validated field type is unsupported"
        raise AssertionError(message)
    return decoder(field.key, value)


def _null(field: FieldDefinition) -> None:
    if field.required or (
        field.type == "boolean" and field.config.get("nullable") is False
    ):
        fail_rule("cannot be null", field=field.key)


def _boolean(key: str, value: object) -> bool:
    if not isinstance(value, bool):
        fail_rule("must be boolean", field=key)
    return value


def _date(key: str, value: object) -> date:
    if not isinstance(value, str):
        fail_rule("must be an ISO date", field=key)
    try:
        return date.fromisoformat(value)
    except ValueError:
        fail_rule("must be an ISO date", field=key)


def _datetime(key: str, value: object) -> datetime:
    if not isinstance(value, str):
        fail_rule("must be an ISO datetime with timezone", field=key)
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        fail_rule("must be an ISO datetime with timezone", field=key)
    if parsed.tzinfo is None:
        fail_rule("requires timezone", field=key)
    return parsed.astimezone(UTC)


_DECODERS = {
    "boolean": _boolean,
    "date": _date,
    "datetime": _datetime,
}


def encode(value: ScalarValue) -> object:
    """Return an exact JSON-compatible value."""
    if isinstance(value, tuple):
        return list(value)
    if isinstance(value, Decimal):
        return format(value, "f")
    if isinstance(value, datetime):
        return value.astimezone(UTC).isoformat().replace("+00:00", "Z")
    if isinstance(value, date):
        return value.isoformat()
    return value
