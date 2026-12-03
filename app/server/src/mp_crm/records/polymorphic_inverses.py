"""Complete native polymorphic endpoints without duplicating relation storage."""

from __future__ import annotations

import json
import re
from copy import deepcopy
from dataclasses import replace
from typing import TYPE_CHECKING, cast

from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.options.sources import catalogs_from_definitions
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import fail_definition
from mp_crm.records.task_context import crm_task_context
from mp_crm.relations.graph import RelationGraph

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence
    from uuid import UUID

    from mp_crm.records.models import ObjectDefinition
    from mp_crm.relations.models import RelationTargetEndpoint


def inverse_names(object_key: str) -> tuple[str, str]:
    words = re.sub(r"([A-Z]+)([A-Z][a-z])", r"\1 \2", object_key)
    words = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", words).split(" ")
    label = " ".join(words)
    return (
        words[0].lower() + "".join(words[1:]) + "s",
        label[0].upper() + label[1:] + "s",
    )


def _available(base: str, occupied: set[str]) -> str:
    result = base[:63]
    number = 1
    while result in occupied:
        number += 1
        suffix = str(number)
        result = base[: 63 - len(suffix)] + suffix
    occupied.add(result)
    return result


def _relations(document: dict[str, object]) -> dict[str, dict[str, object]]:
    return cast("dict[str, dict[str, object]]", document.get("relations", {}))


def _reserved_keys(
    documents: Mapping[str, dict[str, object]],
) -> dict[str, set[str]]:
    occupied = {key: set(_relations(raw)) for key, raw in documents.items()}
    for raw in documents.values():
        for relation in _relations(raw).values():
            target, key = relation.get("target"), relation.get("targetKey")
            if isinstance(target, str) and isinstance(key, str):
                occupied.setdefault(target, set()).add(key)
            endpoints = relation.get("targetEndpoints", {})
            if is_string_object(endpoints):
                for target, endpoint in endpoints.items():
                    if is_string_object(endpoint) and isinstance(
                        key := endpoint.get("key"), str
                    ):
                        occupied.setdefault(target, set()).add(key)
    return occupied


def _retain_applied_endpoints(
    definitions: Sequence[ObjectDefinition],
    documents: Mapping[str, dict[str, object]],
    installed: Mapping[str, ObjectDefinition],
) -> set[str]:
    changed: set[str] = set()
    for source in definitions:
        old = installed.get(source.key)
        if old is None:
            continue
        previous = {item.key: item for item in old.relations}
        for spec in source.relations:
            applied = previous.get(spec.key)
            if (
                spec.inverse_generation == "none"
                or not spec.polymorphic
                or applied is None
                or (spec.kind, spec.source_field)
                != (applied.kind, applied.source_field)
            ):
                continue
            raw = _relations(documents[source.key])[spec.key]
            endpoints = cast("dict[str, object]", raw.get("targetEndpoints", {}))
            for endpoint in applied.target_endpoints:
                target = endpoint.object_key
                if target not in documents or (
                    not spec.task_contexts and target not in spec.allowed_targets
                ):
                    continue
                value = {"key": endpoint.key, "field": endpoint.field}
                if target not in endpoints:
                    endpoints[target] = value
                    raw["targetEndpoints"] = endpoints
                    changed.add(source.key)
                if endpoints[target] != value or target not in installed:
                    continue
                fields = cast("dict[str, object]", documents[target]["fields"])
                old_fields = cast(
                    "dict[str, object]",
                    json.loads(installed[target].snapshot)["fields"],
                )
                if endpoint.field not in fields and endpoint.field in old_fields:
                    fields[endpoint.field] = old_fields[endpoint.field]
                    changed.add(target)
    return changed


def with_polymorphic_inverses(
    definitions: Sequence[ObjectDefinition],
    installed: Mapping[str, ObjectDefinition] | None = None,
) -> tuple[ObjectDefinition, ...]:
    """Fill absent endpoints only; preserve every existing authored endpoint."""
    documents = {
        item.key: cast("dict[str, object]", json.loads(item.snapshot))
        for item in definitions
    }
    changed = _retain_applied_endpoints(definitions, documents, installed or {})
    keys = _reserved_keys(documents)
    field_keys = {
        key: set(cast("dict[str, object]", raw["fields"]))
        for key, raw in documents.items()
    }
    for source in sorted(definitions, key=lambda item: item.key):
        for spec in sorted(source.relations, key=lambda item: item.key):
            if not spec.polymorphic or spec.inverse_generation == "none":
                continue
            raw = _relations(documents[source.key])[spec.key]
            if raw.get("deleted"):
                continue
            targets = (
                tuple(item.key for item in definitions if crm_task_context(item))
                if spec.task_contexts
                else spec.allowed_targets
            )
            endpoints = cast("dict[str, object]", raw.get("targetEndpoints", {}))
            base, _label = inverse_names(source.key)
            for target in sorted(targets):
                if target in endpoints or target not in documents:
                    continue
                key = _available(base, keys[target])
                field = _available(base, field_keys[target])
                endpoints[target] = {"key": key, "field": field}
                cast("dict[str, object]", documents[target]["fields"])[field] = {
                    "type": "relation_many",
                    "storage": "relation",
                    **({"archived": True} if spec.archived else {}),
                }
                raw["targetEndpoints"] = endpoints
                changed.update((source.key, target))
    catalogs = catalogs_from_definitions(definitions)
    result: list[ObjectDefinition] = []
    for original in definitions:
        if original.key not in changed:
            result.append(original)
            continue
        parsed = parse_definition(documents[original.key], option_catalogs=catalogs)
        previous = installed.get(original.key, original) if installed else original
        identities = {field.key: field.id for field in original.fields}
        identities.update({field.key: field.id for field in previous.fields})
        result.append(
            replace(
                parsed,
                id=original.id,
                fields=tuple(
                    replace(field, id=identities.get(field.key, field.id))
                    for field in parsed.fields
                ),
            )
        )
    return tuple(result)


def _retire_inverse_endpoint(
    documents: Mapping[str, dict[str, object]],
    installed: Mapping[str, ObjectDefinition],
    endpoint: RelationTargetEndpoint,
) -> UUID:
    document = documents.get(endpoint.object_key)
    applied = installed.get(endpoint.object_key)
    if document is None or applied is None:
        fail_definition("Retired inverse has no installed target object")
    field = next(
        (item for item in applied.fields if item.key == endpoint.field),
        None,
    )
    fields = cast("dict[str, object]", document["fields"])
    if (
        field is None
        or field.type != "relation_many"
        or field.required
        or endpoint.field not in fields
    ):
        fail_definition("Retired inverse is not an optional relation field")
    del fields[endpoint.field]
    return field.id


def retire_polymorphic_inverses(
    definitions: Sequence[ObjectDefinition],
    installed: Mapping[str, ObjectDefinition],
) -> tuple[tuple[ObjectDefinition, ...], frozenset[UUID]]:
    """Retire inverse descriptors when a managed relation disables generation.

    Preserve the canonical relation, its ID and all persisted relation edges.
    The calling owner must publish the exact removal certificate atomically.
    """
    documents = {
        item.key: cast("dict[str, object]", json.loads(item.snapshot))
        for item in definitions
    }
    removed: set[UUID] = set()
    changed: set[str] = set()
    for source in definitions:
        previous = installed.get(source.key)
        if previous is None:
            continue
        old_relations = {item.key: item for item in previous.relations}
        for relation in source.relations:
            old_spec = old_relations.get(relation.key)
            if (
                old_spec is None
                or not relation.polymorphic
                or relation.inverse_generation != "none"
                or old_spec.inverse_generation == "none"
                or not old_spec.target_endpoints
            ):
                continue
            _relations(documents[source.key])[relation.key].pop("targetEndpoints", None)
            changed.add(source.key)
            for endpoint in old_spec.target_endpoints:
                removed.add(_retire_inverse_endpoint(documents, installed, endpoint))
                changed.add(endpoint.object_key)
    if not changed:
        return tuple(definitions), frozenset()
    catalogs = catalogs_from_definitions(definitions)
    result: list[ObjectDefinition] = []
    for original in definitions:
        if original.key not in changed:
            result.append(original)
            continue
        parsed = parse_definition(documents[original.key], option_catalogs=catalogs)
        field_ids = {item.key: item.id for item in original.fields}
        result.append(
            replace(
                parsed,
                id=original.id,
                fields=tuple(
                    replace(field, id=field_ids.get(field.key, field.id))
                    for field in parsed.fields
                ),
            )
        )
    return tuple(result), frozenset(removed)


def inverse_field_labels(
    definitions: Sequence[ObjectDefinition],
    previous: Sequence[ObjectDefinition] = (),
) -> dict[str, dict[str, str]]:
    existing = {(item.key, field.key) for item in previous for field in item.fields}
    result: dict[str, dict[str, str]] = {}
    for source in definitions:
        for spec in source.relations:
            if not spec.polymorphic:
                continue
            raw = _relations(cast("dict[str, object]", json.loads(source.snapshot)))[
                spec.key
            ]
            endpoints = cast(
                "dict[str, dict[str, str]]", raw.get("targetEndpoints", {})
            )
            for target, endpoint in endpoints.items():
                if (target, endpoint["field"]) not in existing:
                    result.setdefault(target, {})[endpoint["field"]] = inverse_names(
                        source.key
                    )[1]
    return result


def incoming_polymorphic_fields(
    definitions: Sequence[ObjectDefinition],
) -> dict[str, frozenset[str]]:
    """Certify optional inverse extensions through the complete native graph."""
    fields: dict[str, set[str]] = {}
    for relation in RelationGraph(definitions).declared():
        if not relation.spec.polymorphic:
            continue
        for target in relation.targets:
            key = relation.spec.inverse_field(target.key)
            if key is not None and not target.field(key).required:
                fields.setdefault(target.key, set()).add(key)
    return {key: frozenset(value) for key, value in fields.items()}


def with_inverse_labels(
    translations: dict[str, object], labels: Mapping[str, Mapping[str, str]]
) -> dict[str, object]:
    """Default labels in supported/current locales, retaining authored text."""
    if not labels:
        return translations
    result = deepcopy(translations)
    for locale in sorted(result.keys() | {"en", "ru"}):
        resource = cast(
            "dict[str, object]",
            result.setdefault(locale, {"common": {}, "entities": {}}),
        )
        entities = cast("dict[str, dict[str, object]]", resource["entities"])
        for key, names in labels.items():
            entity = entities.setdefault(key, {"fields": {}})
            fields = cast("dict[str, str]", entity["fields"])
            for field, label in names.items():
                fields.setdefault(field, label)
    return result
