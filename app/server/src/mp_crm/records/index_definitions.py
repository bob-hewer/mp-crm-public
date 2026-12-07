"""Validation of metadata-declared scalar indexes."""

import hashlib
import re
from typing import cast

from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.fields.catalogue import ARRAY_TYPES, RELATION_TYPES, TEXT_TYPES
from mp_crm.records.errors import fail_definition
from mp_crm.records.models import FieldDefinition, IndexDefinition, ObjectDefinition

_KEY = re.compile(r"^[a-z][A-Za-z0-9]{0,62}$")
_PROPERTIES = frozenset({"key", "fields", "unique", "method"})
_POSTGRES_IDENTIFIER_LIMIT = 63
_GENERATED_INDEX_PREFIX = "generatedUuid"
_GENERATED_KEY = re.compile(_GENERATED_INDEX_PREFIX + r"[0-9a-f]{32}")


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
                if not f.archived and not f.computed and f.type in TEXT_TYPES
            ),
        )
        for item in raw
    )
    if len({item.key for item in indexes}) != len(indexes):
        fail_definition("Index keys must be unique")
    return indexes


def storage_indexes(definition: ObjectDefinition) -> tuple[IndexDefinition, ...]:
    """Use the same native index and migration path for declared and UUID indexes."""
    generated: list[IndexDefinition] = []
    for field in definition.fields:
        if field.type == "uuid" and field.config["unique"] is True:
            digest = hashlib.sha256(
                f"{definition.key}.{field.key}".encode()
            ).hexdigest()
            generated.append(
                IndexDefinition(
                    _GENERATED_INDEX_PREFIX + digest[:32], (field.key,), unique=True
                )
            )
    return (*definition.indexes, *generated)


def physical_index_name(object_key: str, index_key: str) -> str:
    declared = f"ix_{object_key}_{index_key}"
    if (
        _GENERATED_KEY.fullmatch(index_key)
        and len(declared) > _POSTGRES_IDENTIFIER_LIMIT
    ):
        # The generated index key already encodes the complete schema and field.
        return f"ix_{index_key}"
    return declared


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
    if (
        not isinstance(key, str)
        or not _KEY.fullmatch(key)
        or _GENERATED_KEY.fullmatch(key)
    ):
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
