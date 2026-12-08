"""Validation of metadata-declared indexes and unique field sets."""

import hashlib
import re
from typing import Never
from uuid import UUID, uuid5

from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.fields.catalogue import ARRAY_TYPES, TEXT_TYPES
from mp_crm.records.errors import UniqueSetDefinitionError
from mp_crm.records.models import FieldDefinition, IndexDefinition, ObjectDefinition

_KEY = re.compile(r"^[a-z][A-Za-z0-9]{0,62}$")
_PROPERTIES = frozenset({"key", "fields", "unique", "method"})
_POSTGRES_IDENTIFIER_LIMIT = 63
_POSTGRES_INDEX_COLUMNS = 32
_GENERATED_INDEX_PREFIX = "generatedUuid"
_GENERATED_KEY = re.compile(_GENERATED_INDEX_PREFIX + r"[0-9a-f]{32}")


def fail_index(key: str, diagnostic: str, fields: tuple[str, ...] = ()) -> Never:
    raise UniqueSetDefinitionError(key, diagnostic, fields)


def parse_indexes(
    raw: object,
    fields: tuple[FieldDefinition, ...],
) -> tuple[IndexDefinition, ...]:
    if not is_object_array(raw):
        fail_index("indexListType", "The indexes property must be an array.")
    by_key = {field.key: field for field in fields}
    indexes = tuple(_parse(item, by_key) for item in raw)
    seen_keys: set[str] = set()
    for index in indexes:
        if index.key in seen_keys:
            fail_index(
                "indexDuplicateKey",
                "The index for {0} repeats another index key.",
                index.fields,
            )
        seen_keys.add(index.key)
    return indexes


def has_relation_member(definition: ObjectDefinition, index: IndexDefinition) -> bool:
    return any(definition.field(key).type == "relation" for key in index.fields)


def native_indexes(
    definition: ObjectDefinition, indexes: tuple[IndexDefinition, ...]
) -> tuple[IndexDefinition, ...]:
    return tuple(
        index for index in indexes if not has_relation_member(definition, index)
    )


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


def relation_unique_table_name(object_id: UUID, index_key: str) -> str:
    return "rel_unique_" + uuid5(object_id, "unique:" + index_key).hex


def physical_index_name(object_key: str, index_key: str) -> str:
    declared = f"ix_{object_key}_{index_key}"
    if (
        _GENERATED_KEY.fullmatch(index_key)
        and len(declared) > _POSTGRES_IDENTIFIER_LIMIT
    ):
        # The generated index key already encodes the complete schema and field.
        return f"ix_{index_key}"
    return declared


def _validate_member(
    key: str, fields: dict[str, FieldDefinition], *, allow_relation: bool
) -> None:
    field = fields.get(key)
    if field is None:
        fail_index(
            "indexUnknownField", "Field {0} does not exist on this object.", (key,)
        )
    if field.archived:
        fail_index(
            "indexArchivedField", "Archived field {0} cannot be indexed.", (key,)
        )
    if field.computed:
        fail_index(
            "indexCalculatedField", "Calculated field {0} cannot be indexed.", (key,)
        )
    if field.type in ARRAY_TYPES or field.type == "relation_many":
        fail_index(
            "indexCollectionField",
            "Field {0} contains multiple values; each member must have a single value.",
            (key,),
        )
    if field.type == "relation" and not allow_relation:
        fail_index(
            "indexSingleRelation",
            "Relation field {0} requires a unique set with at least one other field.",
            (key,),
        )


def _parse_members(
    raw: object,
    fields: dict[str, FieldDefinition],
    *,
    unique: bool,
) -> tuple[str, ...]:
    if not is_object_array(raw) or not raw:
        fail_index(
            "indexEmptyFields", "Each index requires a nonempty array of field keys."
        )
    if len(raw) > _POSTGRES_INDEX_COLUMNS:
        fail_index(
            "indexTooManyFields", "A PostgreSQL index supports at most 32 fields."
        )
    keys: list[str] = []
    for key in raw:
        if not isinstance(key, str) or not _KEY.fullmatch(key):
            fail_index(
                "indexInvalidMember",
                "A member must be a field key of at most 63 ASCII letters or digits, "
                "starting with a lowercase letter.",
            )
        if key in keys:
            fail_index(
                "indexRepeatedField",
                "Field {0} occurs more than once in the same index.",
                (key,),
            )
        _validate_member(key, fields, allow_relation=unique and len(raw) > 1)
        keys.append(key)
    return tuple(keys)


def _parse(raw: object, fields: dict[str, FieldDefinition]) -> IndexDefinition:
    if not is_string_object(raw):
        fail_index("indexObjectType", "Each index must be an object.")
    if set(raw) - _PROPERTIES:
        fail_index(
            "indexUnknownProperty",
            "An index supports only key, fields, unique and method.",
        )
    key = raw.get("key")
    unique = raw.get("unique", False)
    method = raw.get("method", "btree")
    if method not in ("btree", "gin_trgm"):
        fail_index("indexUnknownMethod", "The index method must be btree or gin_trgm.")
    if not isinstance(key, str) or not _KEY.fullmatch(key):
        fail_index(
            "indexInvalidKey",
            "An index key must start with a lowercase ASCII letter and contain "
            "up to 63 letters and digits.",
        )
    if _GENERATED_KEY.fullmatch(key):
        fail_index(
            "indexReservedKey", "This index key is reserved for generated UUIDs."
        )
    if not isinstance(unique, bool):
        fail_index("indexUniqueType", "The unique property must be true or false.")
    keys = _parse_members(raw.get("fields"), fields, unique=unique)
    if method == "gin_trgm":
        _validate_trigram(keys, fields, unique=unique)
    return IndexDefinition(key, keys, unique, method)


def _validate_trigram(
    keys: tuple[str, ...], fields: dict[str, FieldDefinition], *, unique: bool
) -> None:
    if unique:
        fail_index(
            "indexTrigramUnique",
            "The gin_trgm method cannot enforce uniqueness for {0}.",
            keys,
        )
    for field in keys:
        if fields[field].type not in TEXT_TYPES:
            fail_index(
                "indexTrigramText",
                "Field {0} is not text and cannot use gin_trgm.",
                (field,),
            )
