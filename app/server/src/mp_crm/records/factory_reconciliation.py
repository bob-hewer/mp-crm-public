"""Three-way factory ownership merge; user authoring is never a replacement input."""

from __future__ import annotations

import json
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, cast
from uuid import UUID

from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.fields.catalogue import RELATION_TYPES
from mp_crm.options.sources import catalogs_from_definitions
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import fail_definition
from mp_crm.records.metadata_protection import (
    USER_OWNED_FACTORY_OBJECTS,
    declared_field_policy,
    object_policy,
)

if TYPE_CHECKING:
    from collections.abc import Sequence

    from mp_crm.records.models import FieldDefinition, ObjectDefinition


@dataclass(frozen=True, slots=True)
class FactorySchemaOperation:
    object_key: str
    kind: str
    key: str
    changes: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class FactorySchemaResult:
    changed_objects: tuple[str, ...]
    operations: tuple[FactorySchemaOperation, ...]
    baseline_action: str
    previous_digest: str | None
    target_digest: str


@dataclass(frozen=True, slots=True)
class FactoryReconciliation:
    definitions: tuple[ObjectDefinition, ...]
    protected: tuple[ObjectDefinition, ...]
    operations: tuple[FactorySchemaOperation, ...]


_ABSENT = object()


def _document(definition: ObjectDefinition) -> dict[str, object]:
    return cast("dict[str, object]", json.loads(definition.snapshot))


def _fields(document: dict[str, object]) -> dict[str, object]:
    return cast("dict[str, object]", document["fields"])


def _indexes(document: dict[str, object]) -> dict[str, object]:
    return {
        str(item["key"]): item
        for item in cast("list[dict[str, object]]", document.get("indexes", []))
    }


def _merge(before: object, installed: object, target: object, path: str) -> object:
    if installed == before:
        return target
    if target in (before, installed):
        return installed
    if all(is_string_object(item) for item in (before, installed, target)):
        old, current, new = (
            cast("dict[str, object]", item) for item in (before, installed, target)
        )
        result: dict[str, object] = {}
        for key in sorted(old.keys() | current.keys() | new.keys()):
            value = _merge(
                old.get(key, _ABSENT),
                current.get(key, _ABSENT),
                new.get(key, _ABSENT),
                path + "." + key,
            )
            if value is not _ABSENT:
                result[key] = value
        return result
    return fail_definition(
        f"Factory schema conflicts with installed settings at '{path}'"
    )


def _same_field(left: FieldDefinition, right: FieldDefinition) -> bool:
    return replace(left, id=UUID(int=0)) == replace(right, id=UUID(int=0))


def _with_identities(
    definition: ObjectDefinition, current: ObjectDefinition
) -> ObjectDefinition:
    identities = {field.key: field.id for field in current.fields}
    return replace(
        definition,
        id=current.id,
        fields=tuple(
            replace(field, id=identities.get(field.key, field.id))
            for field in definition.fields
        ),
    )


def _retire_field(
    source: ObjectDefinition,
    current: ObjectDefinition,
    key: str,
    raw: object,
) -> dict[str, object]:
    field = source.field(key)
    if key in {
        current.title_field,
        current.owner_field,
        current.group_field,
    } or field.type in RELATION_TYPES | {"image"}:
        fail_definition(
            f"Retiring structural factory field '{current.key}.{key}' "
            "requires an explicit migration"
        )
    if not _same_field(field, current.field(key)):
        fail_definition(
            f"Retiring factory field '{current.key}.{key}' "
            "conflicts with installed settings"
        )
    return {
        **cast("dict[str, object]", raw),
        "archived": True,
        "editability": "read_only",
    }


def _reconcile_object(  # noqa: C901, PLR0912, PLR0915 - explicit ownership transition matrix.
    before: ObjectDefinition,
    current: ObjectDefinition,
    target: ObjectDefinition,
    historical: ObjectDefinition | None,
) -> tuple[ObjectDefinition, ObjectDefinition, tuple[FactorySchemaOperation, ...]]:
    old, installed, new = map(_document, (before, current, target))
    old_fields, current_fields, target_fields = map(_fields, (old, installed, new))
    history = _fields(_document(historical)) if historical is not None else {}
    result_fields = dict(current_fields)
    protected_fields = dict(target_fields)
    operations: list[FactorySchemaOperation] = []
    old_by_key = {field.key: field for field in before.fields}
    current_by_key = {field.key: field for field in current.fields}
    new_by_key = {field.key: field for field in target.fields}
    for key, raw in target_fields.items():
        previous = old_fields.get(key, history.get(key, _ABSENT))
        actual = current_fields.get(key, _ABSENT)
        if previous is _ABSENT:
            if actual is not _ABSENT:
                fail_definition(
                    f"New factory field '{current.key}.{key}' "
                    "collides with a user field"
                )
            result_fields[key] = raw
            operations.append(FactorySchemaOperation(current.key, "add_field", key))
            continue
        if actual is _ABSENT:
            if (
                declared_field_policy(previous).delete
                and declared_field_policy(raw).delete
            ):
                protected_fields.pop(key, None)
                continue
            fail_definition(f"Installed factory field '{current.key}.{key}' is missing")
        if current_by_key[key].type != new_by_key[key].type:
            fail_definition(
                f"Factory field type change '{current.key}.{key}' "
                "requires an explicit migration"
            )
        if (
            key not in old_fields
        ):  # Previously retired ownership, never a user collision.
            if actual != previous:
                fail_definition(
                    f"Retired factory field '{current.key}.{key}' has changed"
                )
            merged = raw
        elif _same_field(current_by_key[key], old_by_key[key]):
            merged = raw
        else:
            merged = _merge(previous, actual, raw, current.key + ".fields." + key)
        result_fields[key] = merged
        protected_fields[key] = merged
        if actual != merged:
            changes = tuple(
                sorted(
                    key
                    for key in cast("dict[str, object]", actual).keys()
                    | cast("dict[str, object]", merged).keys()
                    if cast("dict[str, object]", actual).get(key, _ABSENT)
                    != cast("dict[str, object]", merged).get(key, _ABSENT)
                )
            )
            operations.append(
                FactorySchemaOperation(
                    current.key,
                    "restore_field" if current_by_key[key].archived else "change_field",
                    key,
                    changes,
                )
            )
    for key, raw in old_fields.items():
        if key in target_fields:
            continue
        if key not in current_fields:
            fail_definition(f"Installed factory field '{current.key}.{key}' is missing")
        retired = _retire_field(before, current, key, raw)
        result_fields[key] = retired
        protected_fields[key] = retired
        operations.append(FactorySchemaOperation(current.key, "retire_field", key))
    for key, raw in history.items():
        if key in target_fields or key in old_fields:
            continue
        if current_fields.get(key) != raw:
            fail_definition(f"Retired factory field '{current.key}.{key}' has changed")
        protected_fields[key] = raw
    old_indexes, current_indexes, target_indexes = map(_indexes, (old, installed, new))
    old_index_shapes = {item.key: item for item in before.indexes}
    current_index_shapes = {item.key: item for item in current.indexes}
    target_index_shapes = {item.key: item for item in target.indexes}
    result_indexes = dict(current_indexes)
    for key, raw in target_indexes.items():
        if key not in old_indexes and key in current_indexes:
            fail_definition(
                f"New factory index '{current.key}.{key}' collides with a user index"
            )
        if (
            key in old_indexes
            and current_index_shapes.get(key) != old_index_shapes[key]
        ):
            if (
                target_index_shapes[key] != old_index_shapes[key]
                and current_index_shapes.get(key) != target_index_shapes[key]
            ):
                fail_definition(
                    f"Factory index '{current.key}.{key}' "
                    "conflicts with installed settings"
                )
            # A user override survives an unchanged shipped index.
            if target_index_shapes[key] == old_index_shapes[key]:
                continue
        result_indexes[key] = raw
        if current_index_shapes.get(key) != target_index_shapes[key]:
            operations.append(
                FactorySchemaOperation(
                    current.key,
                    "replace_index" if key in current_indexes else "add_index",
                    key,
                )
            )
    for key in old_indexes.keys() - target_indexes.keys():
        if current_index_shapes.get(key) != old_index_shapes[key]:
            fail_definition(
                f"Retiring factory index '{current.key}.{key}' "
                "conflicts with installed settings"
            )
        result_indexes.pop(key, None)
        operations.append(FactorySchemaOperation(current.key, "remove_index", key))
    old_properties = {
        key: value for key, value in old.items() if key not in {"fields", "indexes"}
    }
    current_properties = {
        key: value
        for key, value in installed.items()
        if key not in {"fields", "indexes"}
    }
    target_properties = {
        key: value for key, value in new.items() if key not in {"fields", "indexes"}
    }
    properties = cast(
        "dict[str, object]",
        _merge(old_properties, current_properties, target_properties, current.key),
    )
    result = parse_definition(
        properties
        | {"fields": result_fields, "indexes": list(result_indexes.values())},
        option_catalogs=catalogs_from_definitions((current,)),
    )
    protected_indexes = [
        value for key, value in result_indexes.items() if key in target_indexes
    ]
    protected = parse_definition(
        properties | {"fields": protected_fields, "indexes": protected_indexes},
        option_catalogs=catalogs_from_definitions((current,)),
    )
    if properties != current_properties:
        operations.append(
            FactorySchemaOperation(current.key, "change_object", current.key)
        )
    return (
        _with_identities(result, current),
        _with_identities(protected, current),
        tuple(operations),
    )


def reconcile_factory(  # noqa: C901, PLR0912 - factory entity ownership transition matrix.
    target: Sequence[ObjectDefinition],
    current: Sequence[ObjectDefinition],
    previous: Sequence[ObjectDefinition],
    retired: Sequence[ObjectDefinition] = (),
) -> FactoryReconciliation:
    installed = {item.key: item for item in current}
    before = {item.key: item for item in previous}
    history = {item.key: item for item in retired}
    targets = {item.key: item for item in target}
    definitions: list[ObjectDefinition] = []
    protected: list[ObjectDefinition] = []
    operations: list[FactorySchemaOperation] = []
    for item in sorted(target, key=lambda item: item.key):
        existing = installed.get(item.key)
        prior = before.get(item.key, history.get(item.key))
        # Contact is seeded once. Its installed definition and subsequent
        # lifecycle belong to the administrator, including after upgrades.
        if item.key in USER_OWNED_FACTORY_OBJECTS and (
            existing is not None or prior is not None
        ):
            continue
        if existing is None:
            if (
                prior is not None
                and object_policy(_document(prior)).delete
                and object_policy(_document(item)).delete
            ):
                continue
            if prior is not None:
                fail_definition(f"Installed factory entity '{item.key}' is missing")
            definitions.append(item)
            protected.append(item)
            operations.append(FactorySchemaOperation(item.key, "add_object", item.key))
        elif prior is None:
            fail_definition(
                f"New factory entity '{item.key}' collides with an installed entity"
            )
        else:
            result, owned, changes = _reconcile_object(
                prior, existing, item, history.get(item.key)
            )
            definitions.append(result)
            protected.append(owned)
            operations.extend(changes)
    for key in sorted((before.keys() | history.keys()) - targets.keys()):
        old = before.get(key, history.get(key))
        existing = installed.get(key)
        if old is None or existing is None:
            fail_definition(f"Installed retired factory entity '{key}' is missing")
        if key in {"User", "Group", "Role"} or existing.relations:
            fail_definition(
                f"Retiring structural factory entity '{key}' "
                "requires an explicit migration"
            )
        document = _document(existing)
        if not existing.archived:
            if _document(old) != document:
                fail_definition(
                    f"Retiring factory entity '{key}' conflicts with installed settings"
                )
            document["archived"] = True
            operations.append(FactorySchemaOperation(key, "retire_object", key))
        elif _document(old) != document:
            fail_definition(f"Retired factory entity '{key}' has changed")
        result = _with_identities(
            parse_definition(
                document, option_catalogs=catalogs_from_definitions((existing,))
            ),
            existing,
        )
        definitions.append(result)
        protected.append(result)
    return FactoryReconciliation(
        tuple(definitions), tuple(protected), tuple(operations)
    )
