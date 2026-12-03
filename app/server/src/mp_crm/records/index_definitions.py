"""Validation of metadata-declared scalar indexes."""

import re
from typing import cast

from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.fields.catalogue import ARRAY_TYPES, RELATION_TYPES
from mp_crm.records.errors import fail_definition
from mp_crm.records.models import FieldDefinition, IndexDefinition

_KEY = re.compile(r"^[a-z][A-Za-z0-9]{0,62}$")
_PROPERTIES = frozenset({"key", "fields", "unique", "method"})
_TRIGRAM_TYPES = frozenset({"short_text", "long_text", "url", "email", "phone"})


def parse_indexes(
    raw: object,
    fields: tuple[FieldDefinition, ...],
) -> tuple[IndexDefinition, ...]:
    if not is_object_array(raw):
        fail_definition("indexes must be an array")
    indexes = tuple(
        _parse(
            item,
            frozenset(
                f.key
                for f in fields
                if not f.archived
                and not f.computed
                and f.type not in RELATION_TYPES | ARRAY_TYPES
            ),
            frozenset(
                f.key
                for f in fields
                if not f.archived and not f.computed and f.type in _TRIGRAM_TYPES
            ),
        )
        for item in raw
    )
    if len({item.key for item in indexes}) != len(indexes):
        fail_definition("Index keys must be unique")
    return indexes


def _parse(
    raw: object, fields: frozenset[str], text_fields: frozenset[str]
) -> IndexDefinition:
    if not is_string_object(raw):
        fail_definition("Index must be an object")
    document = raw
    if set(document) - _PROPERTIES:
        fail_definition("Unknown index property")
    key = document.get("key")
    keys = document.get("fields")
    unique = document.get("unique", False)
    method = document.get("method", "btree")
    if method not in ("btree", "gin_trgm"):
        fail_definition("Index method must be btree or gin_trgm")
    if not isinstance(key, str) or not _KEY.fullmatch(key):
        fail_definition("Invalid index key")
    if not is_object_array(keys) or not keys:
        fail_definition("Index fields must be a non-empty array")
    if not all(isinstance(item, str) and item in fields for item in keys):
        fail_definition("Index references an unknown field")
    field_keys = tuple(cast("list[str]", keys))
    if len(set(field_keys)) != len(field_keys) or not isinstance(unique, bool):
        fail_definition("Invalid index fields or unique flag")
    if method == "gin_trgm" and (unique or not set(field_keys) <= text_fields):
        fail_definition("Trigram indexes require non-unique native scalar text fields")
    return IndexDefinition(key, field_keys, unique, method)
