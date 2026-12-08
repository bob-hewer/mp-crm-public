"""Source and applied-model fingerprints plus data-free publication summaries."""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from functools import lru_cache
from typing import TYPE_CHECKING

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.fields.contact_migration import is_contact_projection
from mp_crm.presentation.entity_ui import entity_ui
from mp_crm.records.errors import fail_conflict, fail_definition
from mp_crm.records.field_validation_metadata import validate_validation_paths
from mp_crm.records.naming import physical_table_name
from mp_crm.records.polymorphic_inverses import (
    incoming_polymorphic_fields,
    with_polymorphic_inverses,
)
from mp_crm.records.removals import NO_REMOVALS, SchemaRemovals
from mp_crm.records.schema_change import plan_changes
from mp_crm.records.tag_membership import with_tag_memberships
from mp_crm.relations.graph import RelationGraph

if TYPE_CHECKING:
    from mp_crm.records.schema_change import SchemaChange


if TYPE_CHECKING:
    from collections.abc import Sequence
    from uuid import UUID

    from mp_crm.records.models import ObjectDefinition
    from mp_crm.records.system_catalogue import SystemCatalogue


_MAX_CACHED_SOURCE_CHARACTERS = 262_144
_MAX_CACHED_SOURCE_OBJECTS = 256


def source_digest(definitions: Sequence[ObjectDefinition]) -> str:
    sources = tuple(
        (definition.key, definition.snapshot)
        for definition in sorted(definitions, key=lambda item: item.key)
    )
    bound = sorted(
        {
            (item.key, field.key, field.option_source.revision)
            for item in definitions
            for field in item.fields
            if field.option_source is not None and field.option_source.kind == "catalog"
        }
    )
    if bound:
        sources += (("$optionSources", json.dumps(bound, separators=(",", ":"))),)
    bounded = (
        len(sources) <= _MAX_CACHED_SOURCE_OBJECTS
        and sum(len(key) + len(snapshot) for key, snapshot in sources)
        <= _MAX_CACHED_SOURCE_CHARACTERS
    )
    return (_cached_source_digest if bounded else _source_digest)(sources)


def _source_digest(sources: tuple[tuple[str, str], ...]) -> str:
    documents = [(key, json.loads(snapshot)) for key, snapshot in sources]
    encoded = json.dumps(
        documents, ensure_ascii=False, sort_keys=True, separators=(",", ":")
    )
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


# Cache the pure canonicalization only, keyed by exact current source strings.
# No applied identities, mutable definitions or authoritative reads are cached.
_cached_source_digest = lru_cache(maxsize=16)(_source_digest)


def identity_digest(definitions: Sequence[ObjectDefinition]) -> str:
    """Bind canonical applied object/field keys to their persisted UUIDs."""
    ordered = tuple(sorted(definitions, key=lambda item: item.key))
    objects = {item.key for item in ordered}
    object_ids = {item.id for item in ordered}
    field_ids = [field.id for item in ordered for field in item.fields]
    if (
        len(objects) != len(ordered)
        or len(object_ids) != len(ordered)
        or len(set(field_ids)) != len(field_ids)
        or any(
            len({field.key for field in item.fields}) != len(item.fields)
            for item in ordered
        )
    ):
        message = "Applied cache domain requires unique object and field identities"
        raise ValueError(message)
    identities = [
        (
            item.key,
            str(item.id),
            [
                (field.key, str(field.id))
                for field in sorted(item.fields, key=lambda field: field.key)
            ],
        )
        for item in ordered
    ]
    encoded = json.dumps(identities, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


@dataclass(frozen=True, slots=True)
class SchemaPlan:
    existing: tuple[ObjectDefinition, ...]
    new: tuple[ObjectDefinition, ...]
    changes: tuple[SchemaChange, ...]
    candidates: tuple[ObjectDefinition, ...]
    requested: tuple[ObjectDefinition, ...]
    removed: tuple[ObjectDefinition, ...] = ()

    @property
    def revision(self) -> str:
        return source_digest(self.existing)

    def payload(self) -> dict[str, object]:
        return {
            "baseRevision": self.revision,
            "sourceDigest": source_digest(self.requested),
            "candidateRevision": source_digest(self.candidates),
            "newObjects": [item.key for item in self.new],
            "changes": [
                {
                    "objectKey": change.definition.key,
                    "archiveObject": (
                        change.definition.archived and not change.before.archived
                    ),
                    "restoreObject": (
                        not change.definition.archived and change.before.archived
                    ),
                    "addFields": [field.key for field in change.additions],
                    "expressionRetypes": [
                        {
                            "field": item.after.key,
                            "archive": item.archive.key,
                            "type": item.after.value_type,
                        }
                        for item in change.expression_retypes
                    ],
                    "changeFields": [field.after.key for field in change.updates],
                    "deleteFields": [field.key for field in change.deletions],
                    "archiveFields": [
                        field.after.key
                        for field in change.updates
                        if field.after.archived and not field.before.archived
                    ],
                    "restoreFields": [
                        field.after.key
                        for field in change.updates
                        if not field.after.archived and field.before.archived
                    ],
                    "backfillDefaults": [
                        field.key for field in change.additions if field.has_default
                    ]
                    + [
                        item.after.key
                        for item in change.updates
                        if item.boolean_null_default is not None
                        or item.restore_factory_default
                    ],
                    "addIndexes": [index.key for index in change.added_indexes],
                    "removeIndexes": [index.key for index in change.removed_indexes],
                }
                for change in self.changes
                if change.definition.snapshot != change.before.snapshot
            ],
            "calculatedObjects": sorted(
                {
                    item.key
                    for item in self.candidates
                    if any(field.computed for field in item.fields)
                }
            ),
            "calculationEvaluation": "bounded, inside atomic apply",
            "calculationDataChecked": False,
            "destructiveDataDelete": bool(self.removed)
            or any(change.deletions for change in self.changes),
            "deleteObjects": [item.key for item in self.removed],
        }


def _archived_inverse_additions(
    existing: Sequence[ObjectDefinition], candidates: Sequence[ObjectDefinition]
) -> dict[str, set[str]]:
    old_relation_keys = {
        (item.source.key, item.spec.key)
        for item in RelationGraph(existing).declared()
        if item.spec.archived
    }
    result: dict[str, set[str]] = {}
    for relation in RelationGraph(candidates).declared():
        if (
            relation.source.key,
            relation.spec.key,
        ) in old_relation_keys and relation.spec.archived:
            for target in relation.targets:
                field = relation.spec.inverse_field(target.key)
                if field is not None:
                    result.setdefault(target.key, set()).add(field)
    return result


def _validate_inverse_retirements(
    existing: Sequence[ObjectDefinition],
    candidate: Sequence[ObjectDefinition],
    certified: frozenset[UUID],
) -> None:
    """Only fields abandoned by a deliberate auto-to-none transition qualify."""
    previous = {item.key: item for item in existing}
    proposed = {item.key: item for item in candidate}
    retired: set[UUID] = set()
    for source in existing:
        target_source = proposed.get(source.key)
        if target_source is None:
            continue
        next_relations = {item.key: item for item in target_source.relations}
        for relation in source.relations:
            next_relation = next_relations.get(relation.key)
            if (
                next_relation is None
                or not relation.polymorphic
                or relation.inverse_generation != "auto"
                or next_relation.inverse_generation != "none"
            ):
                continue
            kept = {item.object_key for item in next_relation.target_endpoints}
            for endpoint in relation.target_endpoints:
                if endpoint.object_key in kept:
                    continue
                old_target = previous.get(endpoint.object_key)
                new_target = proposed.get(endpoint.object_key)
                if old_target is None or new_target is None:
                    continue
                if any(field.key == endpoint.field for field in new_target.fields):
                    fail_definition("Retired inverse endpoint field is still declared")
                retired.add(old_target.field(endpoint.field).id)
    if frozenset(retired) != certified:
        fail_definition(
            "Inverse retirement requires an exact owner migration certificate"
        )


def _expression_retypes(
    applied: CalculationCatalogue,
    candidate: CalculationCatalogue,
    key: str,
) -> dict[str, str]:
    before, after = applied.objects[key], candidate.objects[key]
    old = {field.key: field for field in before.fields}
    new = {field.key: field for field in after.fields}
    result: dict[str, str] = {}
    for field in after.fields:
        previous = old.get(field.key)
        if (
            previous is None
            or previous.type != field.type
            or field.type != "expression"
        ):
            continue
        if previous.value_type == field.value_type:
            continue
        used = applied.dependents(key, field.key)
        if used:
            names = ", ".join(sorted({".".join(item.output) for item in used}))
            fail_definition(f"Expression '{key}.{field.key}' is used by {names}")
        archive_key = field.config.get("archivePrevious")
        archive = new.get(archive_key) if isinstance(archive_key, str) else None
        if (
            previous.archived
            or field.archived
            or before.persistence != "physical"
            or field.key in {before.title_field, before.owner_field, before.group_field}
            or archive is None
            or archive.key in old
            or archive.key in result.values()
            or archive.type != previous.value_type
            or archive.config != previous.result_config
            or archive.computed
            or archive.storage != "column"
            or archive.required
            or archive.has_default
            or archive.effective_editability != "read_only"
            or archive.api_write
        ):
            fail_definition(
                "Confirm the type change and preserve the previous expression values"
            )
        result[field.key] = archive.key
    return result


def prepare_plan(  # noqa: PLR0913 - explicit publication inputs
    existing: Sequence[ObjectDefinition],
    requested: Sequence[ObjectDefinition],
    names: set[str],
    catalogue: SystemCatalogue,
    *,
    expected_revision: str | None = None,
    confirmed_field_ids: frozenset[UUID] = frozenset(),
    removals: SchemaRemovals = NO_REMOVALS,
    contact_conversion_ids: frozenset[UUID] = frozenset(),
) -> SchemaPlan:
    if expected_revision is not None and expected_revision != source_digest(existing):
        fail_conflict("Applied schema changed since preview; prepare a new plan")
    if not requested or len({item.key for item in requested}) != len(requested):
        fail_definition("Schema batch must contain unique object definitions")
    applied_by_key = {item.key: item for item in existing}
    applied = CalculationCatalogue(existing)
    existing = applied.definitions
    removed = _removed_objects(existing, removals, catalogue.protected_removals())
    before = {item.key: item for item in existing if item.id not in removals.objects}
    proposed = before | {item.key: item for item in requested}
    tagged = with_polymorphic_inverses(
        with_tag_memberships(tuple(proposed.values()), before), before
    )
    inverse_fields = incoming_polymorphic_fields(tagged)
    for definition in tagged:
        catalogue.validate(
            definition,
            current=applied_by_key.get(definition.key),
            inverse_fields=inverse_fields.get(definition.key, frozenset()),
        )
    changed_keys = dict.fromkeys(
        (
            *(item.key for item in requested),
            *(item.key for item in tagged if item is not proposed[item.key]),
        )
    )
    calculated = CalculationCatalogue(tagged)
    compiled = {item.key: item for item in calculated.definitions}
    changed_keys.update(
        dict.fromkeys(
            _contact_projection_keys(before, compiled, contact_conversion_ids)
        )
    )
    archived_fields = _archived_inverse_additions(existing, tagged)
    _validate_inverse_retirements(existing, tagged, removals.inverse_fields)
    new: list[ObjectDefinition] = []
    changes: list[SchemaChange] = []
    for key in changed_keys:
        definition = compiled[key]
        current = before.get(key)
        if current is not None:
            changes.append(
                plan_changes(
                    current,
                    definition,
                    confirmed_field_ids=confirmed_field_ids,
                    removals=removals,
                    archived_relation_fields=frozenset(archived_fields.get(key, ())),
                    removed_relation_targets=frozenset(item.key for item in removed),
                    contact_conversion_ids=contact_conversion_ids,
                    retype_archives=_expression_retypes(applied, calculated, key),
                )
            )
        else:
            if definition.archived:
                fail_definition("A new object must be active")
            if physical_table_name(definition) in names:
                fail_definition("Unknown existing table conflicts with metadata")
            new.append(definition)
    candidates = before | {item.key: item for item in new}
    candidates.update({item.definition.key: item.definition for item in changes})
    candidates = {
        item.key: item
        for item in CalculationCatalogue(tuple(candidates.values())).definitions
    }
    _validate_views(tuple(candidates.values()))
    graph = RelationGraph(tuple(candidates.values()))
    validate_validation_paths(tuple(candidates.values()), graph)
    old_relations = RelationGraph(existing).declared()
    new_relation_ids = {item.id for item in graph.declared()}
    deleted_relations = frozenset(
        item.id for item in old_relations if item.id not in new_relation_ids
    )
    if deleted_relations != removals.relations:
        fail_definition("Relation deletion confirmations do not match the plan")
    deleted_ids = {field.id for change in changes for field in change.deletions}
    _validate_contact_conversions(changes, contact_conversion_ids)
    if frozenset(deleted_ids) != (
        confirmed_field_ids | removals.empty_schedule_fields | removals.inverse_fields
    ):
        fail_definition("Field deletion confirmations do not match the plan")
    return SchemaPlan(
        tuple(existing),
        tuple(new),
        tuple(changes),
        tuple(candidates.values()),
        tuple(requested),
        removed,
    )


def _validate_contact_conversions(
    changes: Sequence[SchemaChange], authorized: frozenset[UUID]
) -> None:
    converted = frozenset(
        item.before.id
        for change in changes
        for item in change.updates
        if item.contact_conversion
    )
    if converted != authorized:
        fail_definition("Contact conversion identities do not match the upgrade plan")


def _contact_projection_keys(
    before: dict[str, ObjectDefinition],
    compiled: dict[str, ObjectDefinition],
    conversion_ids: frozenset[UUID],
) -> tuple[str, ...]:
    if not conversion_ids:
        return ()
    return tuple(
        key
        for key, old in before.items()
        if key in compiled
        and any(
            is_contact_projection(old.field(field.key), field)
            for field in compiled[key].fields
            if field.key in {item.key for item in old.fields}
        )
    )


def _removed_objects(
    existing: Sequence[ObjectDefinition],
    removals: SchemaRemovals,
    factory_keys: frozenset[str],
) -> tuple[ObjectDefinition, ...]:
    removed = tuple(item for item in existing if item.id in removals.objects)
    if any(item.persistence != "physical" for item in removed):
        fail_definition("System entities cannot be deleted")
    if any(item.key in factory_keys for item in removed):
        fail_definition("Factory entities cannot be deleted")
    if len(removed) != len(removals.objects):
        fail_definition("Object deletion confirmations do not match the plan")
    return removed


def _validate_views(definitions: Sequence[ObjectDefinition]) -> None:
    for definition in definitions:
        entity_ui(definition)
