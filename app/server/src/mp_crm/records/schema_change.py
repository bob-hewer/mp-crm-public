"Pure schema evolution plan with stable identities and explicit unsupported changes."

from __future__ import annotations

from dataclasses import dataclass, replace
from typing import TYPE_CHECKING

from mp_crm.fields.catalogue import RELATION_TYPES
from mp_crm.fields.configuration import option_keys
from mp_crm.fields.contact_migration import is_contact_conversion, is_contact_projection
from mp_crm.records.errors import fail_definition
from mp_crm.records.index_definitions import storage_indexes
from mp_crm.records.removals import NO_REMOVALS, SchemaRemovals
from mp_crm.relations.models import relation_identity

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.records.models import FieldDefinition, IndexDefinition, ObjectDefinition
    from mp_crm.relations.models import RelationSpec


@dataclass(frozen=True, slots=True)
class FieldChange:
    before: FieldDefinition
    after: FieldDefinition
    contact_conversion: bool = False
    contact_projection: bool = False

    @property
    def native_option_keys_changed(self) -> bool:
        """Shared sources can change enum constraints without author JSON edits."""
        return (
            self.before.type == self.after.type
            and self.after.type in {"enum", "multi_enum"}
            and set(option_keys(self.before.config))
            != set(option_keys(self.after.config))
        )

    @property
    def pipeline_initial_default(self) -> bool:
        """Pipeline activation assigns empty preexisting statuses to its start."""
        return (
            self.before.config.get("pipelineRole") != "status"
            and self.after.config.get("pipelineRole") == "status"
            and self.after.type == "enum"
            and self.after.required
            and self.after.has_default
        )

    @property
    def restore_factory_default(self) -> bool:
        """A retired factory column may have acquired nulls in newer records."""
        return (
            self.before.archived
            and self.before.editability == "read_only"
            and not self.after.archived
            and self.after.required
            and self.after.has_default
            and not self.after.computed
            and self.after.type not in RELATION_TYPES
        )

    @property
    def boolean_null_default(self) -> bool | None:
        """Only the nullable-to-two-state boolean transition replaces existing nulls."""
        if (
            self.before.type == self.after.type == "boolean"
            and self.before.config.get("nullable") is not False
            and self.after.config.get("nullable") is False
            and not self.before.virtual
            and not self.after.computed
            and not self.after.archived
            and isinstance(self.after.default, bool)
        ):
            return self.after.default
        return None


@dataclass(frozen=True, slots=True)
class ExpressionRetype:
    before: FieldDefinition
    archive: FieldDefinition
    after: FieldDefinition


@dataclass(frozen=True, slots=True)
class SchemaChange:
    before: ObjectDefinition
    definition: ObjectDefinition
    additions: tuple[FieldDefinition, ...]
    deletions: tuple[FieldDefinition, ...]
    updates: tuple[FieldChange, ...]
    added_indexes: tuple[IndexDefinition, ...]
    removed_indexes: tuple[IndexDefinition, ...]
    expression_retypes: tuple[ExpressionRetype, ...] = ()


def _relation_shape(relation: RelationSpec) -> RelationSpec:
    return (
        replace(
            relation,
            archived=False,
            allowed_targets=(),
            target_key=None,
            target_endpoints=(),
            inverse_generation="auto",
        )
        if relation.polymorphic
        else replace(relation, archived=False, target_key=None)
    )


def _validate_identity_and_relations(
    applied: ObjectDefinition,
    candidate: ObjectDefinition,
    removals: SchemaRemovals,
    removed_relation_targets: frozenset[str],
) -> None:
    if (applied.key, applied.persistence) != (candidate.key, candidate.persistence):
        fail_definition("Entity key and persistence are immutable")
    old_relations = {relation.key: relation for relation in applied.relations}
    new_relations = {relation.key: relation for relation in candidate.relations}
    for key, relation in old_relations.items():
        next_relation = new_relations.get(key)
        if (
            next_relation is None
            and relation_identity(applied.id, key) in removals.relations
        ):
            continue
        before = _relation_shape(relation)
        after = _relation_shape(next_relation) if next_relation is not None else None
        if next_relation is not None:
            endpoints = {
                item.object_key: item for item in next_relation.target_endpoints
            }
            if (
                relation.target_key is not None
                and next_relation.target_key != relation.target_key
            ) or any(
                endpoints.get(item.object_key) != item
                and not (
                    relation.task_contexts
                    and item.object_key in removed_relation_targets
                    and item.object_key not in endpoints
                )
                for item in relation.target_endpoints
                if not (
                    relation.polymorphic
                    and relation.inverse_generation == "auto"
                    and next_relation.inverse_generation == "none"
                    and removals.inverse_fields
                    and item.object_key not in endpoints
                )
            ):
                fail_definition("An applied relation inverse key or field is immutable")
        if after is not None and not before.polymorphic and before.target_field is None:
            # An inverse field exposes existing edges; it cannot change their
            # identity, cardinality, source or target. Graph/data preflight still
            # validates the newly declared endpoint and required memberships.
            after = replace(after, target_field=None)
        if after != before:
            fail_definition(
                "Changing or removing an applied relation requires an explicit "
                "migration"
            )
    if (
        applied.owner_field is not None
        and candidate.owner_field not in {None, applied.owner_field}
    ) or (
        (applied.owner_field or applied.group_field)
        and applied.group_field != candidate.group_field
    ):
        fail_definition(
            "Changing an applied ownership mapping requires an explicit migration"
        )


def plan_changes(  # noqa: C901, PLR0913 - explicit native transition authorizations
    applied: ObjectDefinition,
    candidate: ObjectDefinition,
    *,
    confirmed_field_ids: frozenset[UUID] = frozenset(),
    removals: SchemaRemovals = NO_REMOVALS,
    archived_relation_fields: frozenset[str] = frozenset(),
    removed_relation_targets: frozenset[str] = frozenset(),
    contact_conversion_ids: frozenset[UUID] = frozenset(),
    retype_archives: dict[str, str] | None = None,
) -> SchemaChange:
    _validate_identity_and_relations(
        applied, candidate, removals, removed_relation_targets
    )
    old_fields = {field.key: field for field in applied.fields}
    candidate_keys = {field.key for field in candidate.fields}
    deletions = tuple(
        field for key, field in old_fields.items() if key not in candidate_keys
    )
    for field in deletions:
        empty_schedule = field.id in removals.empty_schedule_fields
        retired_inverse = field.id in removals.inverse_fields
        if field.type == "image":
            fail_definition("The service image field cannot be deleted")
        if (
            field.id not in confirmed_field_ids
            and not empty_schedule
            and not retired_inverse
        ):
            fail_definition("Permanent field deletion requires explicit confirmation")
        if (
            not field.archived
            and not removals.active_fields
            and not empty_schedule
            and not retired_inverse
        ):
            fail_definition("Archive a field before permanent deletion")
        if (
            field.type in RELATION_TYPES
            and not removals.relations
            and not retired_inverse
        ):
            fail_definition("Delete a relation before deleting its endpoint field")
        if field.key == applied.title_field:
            fail_definition("The title field cannot be deleted")
        if field.key in {applied.owner_field, applied.group_field}:
            fail_definition("An access-mapping field cannot be deleted")
        if any(field.key in index.fields for index in candidate.indexes):
            fail_definition("Remove field indexes before permanent deletion")
    retypes = retype_archives or {}
    archive_ids = {archive: old_fields[key].id for key, archive in retypes.items()}
    fields = tuple(
        replace(field, id=archive_ids[field.key])
        if field.key in archive_ids
        else replace(field, id=old_fields[field.key].id)
        if field.key in old_fields and field.key not in retypes
        else field
        for field in candidate.fields
    )
    definition = replace(candidate, id=applied.id, fields=fields)
    additions = tuple(
        field
        for field in fields
        if field.key in retypes
        or (field.key not in old_fields and field.key not in archive_ids)
    )
    _validate_additions(
        additions,
        physical=definition.persistence == "physical",
        archived_relation_fields=archived_relation_fields,
    )
    updates: list[FieldChange] = []
    for field in fields:
        before = old_fields.get(field.key)
        if before is None or before == field or field.key in retypes:
            continue
        conversion = before.id in contact_conversion_ids and is_contact_conversion(
            before, field
        )
        projection = bool(contact_conversion_ids) and is_contact_projection(
            before, field
        )
        if not (conversion or projection) and (
            before.type != field.type
            or (before.value_type != field.value_type and not before.virtual)
        ):
            fail_definition("Field type conversion requires a separate migration")
        updates.append(
            FieldChange(
                before,
                field,
                contact_conversion=conversion,
                contact_projection=projection,
            )
        )
    old_indexes = {index.key: index for index in storage_indexes(applied)}
    new_indexes = {index.key: index for index in storage_indexes(definition)}
    removed = tuple(
        index for key, index in old_indexes.items() if new_indexes.get(key) != index
    )
    added = tuple(
        index for key, index in new_indexes.items() if old_indexes.get(key) != index
    )
    return SchemaChange(
        applied,
        definition,
        additions,
        deletions,
        tuple(updates),
        added,
        removed,
        tuple(
            ExpressionRetype(
                old_fields[key], definition.field(archive), definition.field(key)
            )
            for key, archive in retypes.items()
        ),
    )


def _validate_additions(
    additions: tuple[FieldDefinition, ...],
    *,
    physical: bool,
    archived_relation_fields: frozenset[str],
) -> None:
    for field in additions:
        if field.archived and not (
            field.key in archived_relation_fields and field.type in RELATION_TYPES
        ):
            fail_definition("A new field must be active")
        if not physical and field.required and not field.has_default:
            fail_definition(
                "An added required system field needs an explicit valid default"
            )
