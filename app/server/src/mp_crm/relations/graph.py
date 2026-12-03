"""Resolve endpoint types once from the complete applied/candidate metadata set."""

from __future__ import annotations

from dataclasses import dataclass, replace
from typing import TYPE_CHECKING
from uuid import uuid5

from mp_crm.records.errors import fail_definition, fail_value
from mp_crm.records.immutable_values import PublishedGraph
from mp_crm.records.task_context import crm_task_context
from mp_crm.relations.models import RelationDefinition

if TYPE_CHECKING:
    from collections.abc import Sequence

    from mp_crm.records.models import ObjectDefinition


def _validate_description_keys(definitions: Sequence[ObjectDefinition]) -> None:
    keys = {
        (source.key, spec.key) for source in definitions for spec in source.relations
    }
    for source in definitions:
        for spec in source.relations:
            addresses = [(item.object_key, item.key) for item in spec.target_endpoints]
            if spec.target_key is not None:
                if spec.target is None:
                    fail_definition("Inverse relation key requires a static target")
                addresses.append((spec.target, spec.target_key))
            for address in addresses:
                if address in keys:
                    fail_definition(
                        f"Relation key '{address[0]}.{address[1]}' is already in use"
                    )
                keys.add(address)


@dataclass(frozen=True, slots=True)
class PreparedRelations:
    include_archived_objects: bool
    objects: dict[str, ObjectDefinition]
    declared_relations: dict[tuple[str, str], RelationDefinition]
    relations: dict[tuple[str, str], RelationDefinition]
    declared_endpoints: dict[tuple[str, str], RelationDefinition]
    endpoints: dict[tuple[str, str], RelationDefinition]


class RelationGraph(PublishedGraph):
    def prepared(self) -> PreparedRelations:
        """Export native prepared state to the closed publication codec."""
        return PreparedRelations(
            self._include_archived_objects,
            self._objects,
            self._declared_relations,
            self._relations,
            self._declared_endpoints,
            self._endpoints,
        )

    @classmethod
    def from_prepared(
        cls, state: PreparedRelations, *, immutable: bool = False
    ) -> RelationGraph:
        """Restore already checked descriptors without rebuilding the graph."""
        self = cls.__new__(cls)
        self._include_archived_objects = state.include_archived_objects
        self._objects = state.objects
        self._declared_relations = state.declared_relations
        self._relations = state.relations
        self._declared_endpoints = state.declared_endpoints
        self._endpoints = state.endpoints
        self.sealed = immutable
        return self

    def __init__(
        self,
        definitions: Sequence[ObjectDefinition],
        *,
        include_archived_objects: bool = False,
    ) -> None:
        _validate_description_keys(definitions)
        self._include_archived_objects = include_archived_objects
        self._objects = {item.key: item for item in definitions}
        self._declared_relations: dict[tuple[str, str], RelationDefinition] = {}
        self._relations: dict[tuple[str, str], RelationDefinition] = {}
        self._declared_endpoints: dict[tuple[str, str], RelationDefinition] = {}
        self._endpoints: dict[tuple[str, str], RelationDefinition] = {}

        for source in definitions:
            for declared in source.relations:
                spec = declared
                if spec.task_contexts:
                    spec = replace(
                        spec,
                        allowed_targets=tuple(
                            sorted(
                                item.key
                                for item in definitions
                                if crm_task_context(item)
                            )
                        ),
                    )
                keys = spec.allowed_targets if spec.target is None else (spec.target,)
                if any(item.object_key not in keys for item in spec.target_endpoints):
                    fail_definition("Inverse endpoint references a disallowed target")
                targets = tuple(self._target(key) for key in keys)
                relation = RelationDefinition(
                    uuid5(source.id, "relation:" + spec.key), source, spec, targets
                )
                visible = not spec.archived and (
                    include_archived_objects
                    or (
                        not source.archived
                        and (
                            spec.task_contexts
                            or not any(target.archived for target in targets)
                        )
                    )
                )
                address = (source.key, spec.key)
                self._declared_relations[address] = relation
                if visible:
                    self._relations[address] = relation
                self._bind(
                    source,
                    spec.source_field,
                    relation,
                    many=spec.source_many,
                    active=not spec.archived,
                )
                self._bind_inverses(relation)

        for definition in definitions:
            for field in definition.fields:
                if (
                    field.type in {"relation", "relation_many"}
                    and (definition.key, field.key) not in self._declared_endpoints
                ):
                    fail_definition("Orphan relation field has no registered endpoint")
            self._access_mapping(definition, definition.owner_field, "User")
            self._access_mapping(definition, definition.group_field, "Group")

    def _bind_inverses(self, relation: RelationDefinition) -> None:
        for target in relation.targets:
            field = relation.spec.inverse_field(target.key)
            if field is not None:
                self._bind(
                    target,
                    field,
                    relation,
                    many=relation.spec.target_many,
                    active=not relation.spec.archived,
                )

    def _target(self, key: str) -> ObjectDefinition:
        target = self._objects.get(key)
        if target is None:
            fail_definition("Relation references an unknown target object")
        return target

    def _bind(
        self,
        owner: ObjectDefinition,
        field_key: str,
        relation: RelationDefinition,
        *,
        many: bool,
        active: bool,
    ) -> None:
        fields = {field.key: field for field in owner.fields}
        field = fields.get(field_key)
        if field is None or field.type != ("relation_many" if many else "relation"):
            fail_definition("Relation endpoint field has incompatible cardinality")
        if field.archived == active:
            fail_definition(
                "Relation endpoint archival must match the relation lifecycle state"
            )
        address = (owner.key, field_key)
        if address in self._declared_endpoints:
            fail_definition("A relation field cannot belong to multiple relations")
        self._declared_endpoints[address] = relation
        if active and (
            self._include_archived_objects
            or (
                not relation.source.archived
                and (
                    relation.spec.task_contexts
                    or not any(item.archived for item in relation.targets)
                )
            )
        ):
            self._endpoints[address] = relation

    def _access_mapping(
        self, owner: ObjectDefinition, field_key: str | None, target_key: str
    ) -> None:
        if field_key is None:
            return
        relation = self._declared_endpoints.get((owner.key, field_key))
        if relation is None or relation.spec.archived:
            fail_definition("Access mapping requires an active relation")
        spec = relation.spec
        if (
            relation.source.key != owner.key
            or spec.source_field != field_key
            or spec.target != target_key
            or spec.source_many
        ):
            fail_definition(
                "Access mapping requires a source to-one relation to " + target_key
            )

    def get(self, source_key: str, relation_key: str) -> RelationDefinition:
        result = self._relations.get((source_key, relation_key))
        if result is None:
            fail_value("Unknown or archived relation")
        return result

    def endpoint(self, object_key: str, field_key: str) -> RelationDefinition:
        result = self._endpoints.get((object_key, field_key))
        if result is None:
            fail_definition("Unknown or archived relation endpoint")
        return result

    def definition(self, object_key: str) -> ObjectDefinition:
        return self._target(object_key)

    def all(self) -> tuple[RelationDefinition, ...]:
        """Return runtime-active relations only."""
        return tuple(self._relations.values())

    def declared(self) -> tuple[RelationDefinition, ...]:
        """Return active and archived declarations for schema lifecycle validation."""
        return tuple(self._declared_relations.values())
