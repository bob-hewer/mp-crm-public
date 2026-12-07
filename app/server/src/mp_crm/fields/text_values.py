"""Text and HTTP URL normalization without network access."""

from __future__ import annotations

from typing import TYPE_CHECKING

from pydantic import AnyHttpUrl, TypeAdapter, ValidationError

from mp_crm.fields.catalogue import SHORT_TEXT_LIMIT
from mp_crm.fields.configuration import option_keys
from mp_crm.records.errors import fail_rule

if TYPE_CHECKING:
    from mp_crm.records.models import FieldDefinition


_HTTP_URL = TypeAdapter(AnyHttpUrl)


def text(field: FieldDefinition, value: object) -> str:
    if not isinstance(value, str):
        fail_rule("must be a string", field=field.key)
    minimum = field.config.get("minLength")
    maximum = field.config.get("maxLength")
    if field.type in {"short_text", "auto_number"} and len(value) > SHORT_TEXT_LIMIT:
        fail_rule("exceeds its native text length", field=field.key)
    if isinstance(minimum, int) and len(value) < minimum:
        fail_rule("is shorter than minLength", field=field.key)
    if isinstance(maximum, int) and len(value) > maximum:
        fail_rule("is longer than maxLength", field=field.key)
    return value


def url(field: FieldDefinition, value: object) -> str:
    if not isinstance(value, str):
        fail_rule("must be an HTTP or HTTPS URL", field=field.key)
    try:
        normalized = str(_HTTP_URL.validate_python(value))
    except ValidationError:
        fail_rule("must be an HTTP or HTTPS URL", field=field.key)
    return text(field, normalized)


def enum(field: FieldDefinition, value: object) -> str:
    if not isinstance(value, str) or value not in option_keys(field.config):
        fail_rule("must be one configured enum option", field=field.key)
    return value
