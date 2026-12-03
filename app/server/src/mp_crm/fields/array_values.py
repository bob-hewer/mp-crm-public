"""Ordered native string arrays with explicit NULL and duplicate semantics."""

from __future__ import annotations

from typing import TYPE_CHECKING, cast
from uuid import UUID

from mp_crm.core.contracts.value_shapes import is_object_array
from mp_crm.fields.catalogue import MAX_ARRAY_ITEMS
from mp_crm.fields.configuration import option_keys
from mp_crm.fields.contact_values import email, phone
from mp_crm.fields.text_values import url
from mp_crm.records.errors import fail_rule, fail_value

if TYPE_CHECKING:
    from mp_crm.records.models import FieldDefinition

_TEXT_ARRAY_DECODERS = {"multi_url": url, "multi_email": email, "multi_phone": phone}


def array(field: FieldDefinition, value: object) -> tuple[str, ...]:
    if not is_object_array(value) or any(not isinstance(item, str) for item in value):
        fail_rule("must be an array of strings", field=field.key)
    if len(value) > MAX_ARRAY_ITEMS:
        fail_rule("exceeds the supported array size", field=field.key)
    items = tuple(cast("list[str]", value))
    if field.type == "attachments":
        items = _attachment_ids(items)
    if field.type == "multi_enum":
        if any(item not in option_keys(field.config) for item in items):
            fail_rule("contains an unknown enum option", field=field.key)
        items = tuple(dict.fromkeys(items))
    decoder = _TEXT_ARRAY_DECODERS.get(field.type)
    if decoder is not None:
        items = tuple(decoder(field, item) for item in items)
    minimum, maximum = field.config.get("minItems"), field.config.get("maxItems")
    if isinstance(minimum, int) and len(items) < minimum:
        fail_rule("contains fewer than minItems", field=field.key)
    if isinstance(maximum, int) and len(items) > maximum:
        fail_rule("contains more than maxItems", field=field.key)
    return items


def _attachment_ids(items: tuple[str, ...]) -> tuple[str, ...]:
    try:
        identities = tuple(str(UUID(item)) for item in items)
    except ValueError:
        fail_value("Attachments require file identities")
    if len(set(identities)) != len(identities):
        fail_value("Attachment identities must be unique")
    return identities
