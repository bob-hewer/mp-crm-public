"""Compile final grants into compact field sets and ready row constraints."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, replace
from functools import lru_cache
from types import MappingProxyType
from typing import TYPE_CHECKING, Literal, NamedTuple

from mp_crm.core.access.effective_acl import RECORD_ACTIONS, EffectiveACL
from mp_crm.records.field_catalogue import readable_fields
from mp_crm.records.selection import RowVisibility, TargetMatch

if TYPE_CHECKING:
    from collections.abc import Iterator, Sequence
    from uuid import UUID

    from mp_crm.core.access.effective_acl import EffectiveObjectACL
    from mp_crm.core.access.models import PermissionScope, PolicyState, RecordAction
    from mp_crm.records.models import FieldDefinition, ObjectDefinition
    from mp_crm.relations.graph import RelationGraph


type FieldRepresentation = Literal["FULL", "ALL_EXCEPT", "ONLY", "NONE"]
_EMPTY_FIELDS: frozenset[UUID] = frozenset()


@dataclass(frozen=True, slots=True)
class FieldAccessPlan:
    representation: FieldRepresentation
    domain: frozenset[UUID]
    members: frozenset[UUID]

    def allows(self, field_id: UUID) -> bool:
        if self.representation == "NONE":
            return False
        if self.representation == "ONLY":
            return field_id in self.members
        return field_id in self.domain and (
            self.representation == "FULL" or field_id not in self.members
        )

    def allowed_ids(self) -> frozenset[UUID]:
        if self.representation == "FULL":
            return self.domain
        if self.representation == "ALL_EXCEPT":
            return self.domain - self.members
        return self.members


def compile_fields(
    domain: frozenset[UUID], allowed: frozenset[UUID]
) -> FieldAccessPlan:
    permitted = domain & allowed
    if not permitted:
        return FieldAccessPlan("NONE", domain, frozenset())
    if permitted == domain:
        return FieldAccessPlan("FULL", domain, frozenset())
    excluded = domain - permitted
    if len(excluded) < len(permitted):
        return FieldAccessPlan("ALL_EXCEPT", domain, excluded)
    return FieldAccessPlan("ONLY", domain, permitted)


@dataclass(frozen=True, slots=True)
class ObjectAccessPlan:
    definition: ObjectDefinition
    scopes: Mapping[RecordAction, PermissionScope]
    row_visibility: Mapping[RecordAction, RowVisibility]
    read: FieldAccessPlan
    edit: FieldAccessPlan
    # Derived applicability of the same Edit grant, not new field permissions.
    initial_values: FieldAccessPlan
    inverse_edit: FieldAccessPlan
    fields: Mapping[str, UUID]
    field_definitions: Mapping[str, FieldDefinition]
    read_keys: frozenset[str]
    hidden_keys: frozenset[str]

    def project_values[T](self, values: dict[str, T]) -> dict[str, T]:
        unknown = values.keys() - self.fields.keys()
        if unknown:
            self.definition.field(next(iter(unknown)))
        if self.read.representation == "FULL":
            return dict(values)
        if self.read.representation == "NONE":
            return {}
        if self.read.representation == "ONLY":
            return {key: values[key] for key in self.read_keys if key in values}
        result = dict(values)
        for key in self.hidden_keys:
            result.pop(key, None)
        return result


@dataclass(frozen=True, slots=True)
class EffectiveAccessPlan:
    acl: EffectiveACL
    objects: Mapping[str, ObjectAccessPlan]
    graph: RelationGraph | None = None
    actor_id: UUID | None = None
    groups: tuple[UUID, ...] = ()


def _visibility(
    definition: ObjectDefinition,
    scope: PermissionScope,
    graph: RelationGraph | None,
    actor_id: UUID | None,
    groups: tuple[UUID, ...],
) -> RowVisibility:
    if scope == "all":
        return RowVisibility(unrestricted=True)
    if scope == "denied" or definition.archived or actor_id is None or graph is None:
        return RowVisibility()
    alternatives: list[TargetMatch] = []
    if definition.owner_field is not None:
        alternatives.append(
            TargetMatch(
                graph.endpoint(definition.key, definition.owner_field), (actor_id,)
            )
        )
    if scope == "group" and definition.group_field is not None:
        alternatives.append(
            TargetMatch(graph.endpoint(definition.key, definition.group_field), groups)
        )
    return RowVisibility(alternatives=tuple(alternatives))


class _FieldInput(NamedTuple):
    key: str
    id: UUID
    archived: bool
    api_read: bool
    computed: bool
    api_write: bool
    editability: str
    envelope: bool


@dataclass(frozen=True, slots=True)
class _CompiledFields:
    read: FieldAccessPlan
    edit: FieldAccessPlan
    initial: FieldAccessPlan
    inverse_edit: FieldAccessPlan
    fields: Mapping[str, UUID]
    read_keys: frozenset[str]
    hidden_keys: frozenset[str]


def _compile_field_plans(
    fields: tuple[_FieldInput, ...],
    scopes: tuple[bool, bool, bool],
    grants: tuple[frozenset[UUID], frozenset[UUID], frozenset[UUID]],
) -> _CompiledFields:
    domain = frozenset(field.id for field in fields)
    write_domain = frozenset(field.id for field in fields if not field.envelope)
    readable = (
        frozenset(
            field.id
            for field in fields
            if not field.archived and field.api_read and field.id in grants[0]
        )
        if scopes[0]
        else _EMPTY_FIELDS
    )
    editable = frozenset(
        field.id
        for field in fields
        if field.id in readable and not field.computed and field.api_write
    )
    update = editable & grants[1] if scopes[1] else _EMPTY_FIELDS
    ordinary_update = update - frozenset(
        field.id for field in fields if field.editability == "read_only_after_create"
    )
    initial = editable & grants[2] if scopes[2] else _EMPTY_FIELDS
    return _CompiledFields(
        compile_fields(domain, readable),
        compile_fields(write_domain, ordinary_update),
        compile_fields(write_domain, initial),
        compile_fields(write_domain, update),
        MappingProxyType({field.key: field.id for field in fields}),
        frozenset(field.key for field in fields if field.id in readable),
        frozenset(field.key for field in fields if field.id not in readable),
    )


# Retain only exact immutable compiler inputs and outputs. Metadata objects,
# row predicates, actor/groups and transaction state are rebound by the caller.
_cached_field_plans = lru_cache(maxsize=64)(_compile_field_plans)
_MAX_CACHED_FIELDS = 4096


def _object_plan(
    acl: EffectiveObjectACL,
    definition: ObjectDefinition,
    graph: RelationGraph | None,
    actor_id: UUID | None,
    groups: tuple[UUID, ...],
) -> ObjectAccessPlan:
    fields = tuple(
        _FieldInput(
            field.key,
            field.id,
            field.archived,
            field.api_read,
            field.computed,
            field.api_write,
            field.editability,
            field.storage == "envelope",
        )
        for field in readable_fields(definition)
    )
    compile_fields_for_domain = (
        _cached_field_plans
        if len(fields) <= _MAX_CACHED_FIELDS
        else _compile_field_plans
    )
    compiled = compile_fields_for_domain(
        fields,
        (
            acl.scopes["read"] != "denied",
            acl.scopes["update"] != "denied",
            acl.scopes["create"] != "denied",
        ),
        (acl.read_fields, acl.edit_fields, acl.initial_value_fields),
    )
    visibility: dict[RecordAction, RowVisibility] = {
        action: _visibility(definition, acl.scopes[action], graph, actor_id, groups)
        for action in RECORD_ACTIONS
    }
    return ObjectAccessPlan(
        definition,
        acl.scopes,
        MappingProxyType(visibility),
        compiled.read,
        compiled.edit,
        compiled.initial,
        compiled.inverse_edit,
        compiled.fields,
        MappingProxyType({field.key: field for field in readable_fields(definition)}),
        compiled.read_keys,
        compiled.hidden_keys,
    )


def compile_access_plan(
    acl: EffectiveACL,
    definitions: Sequence[ObjectDefinition],
    *,
    graph: RelationGraph | None = None,
    actor_id: UUID | None = None,
    groups: tuple[UUID, ...] = (),
) -> EffectiveAccessPlan:
    """Compile only the already merged canonical ACL; no roles or SQL here."""
    return EffectiveAccessPlan(
        acl,
        MappingProxyType(
            {
                definition.key: _object_plan(
                    acl.objects[definition.key], definition, graph, actor_id, groups
                )
                for definition in definitions
            }
        ),
        graph,
        actor_id,
        groups,
    )


@dataclass(frozen=True, slots=True)
class PreparedObjectPlan:
    scopes: Mapping[RecordAction, PermissionScope]
    read: FieldAccessPlan
    edit: FieldAccessPlan
    initial_values: FieldAccessPlan
    inverse_edit: FieldAccessPlan
    fields: Mapping[str, UUID]
    read_keys: frozenset[str]
    hidden_keys: frozenset[str]


@dataclass(frozen=True, slots=True)
class PreparedAccessPlan:
    """Immutable publication-owned result, without mutable metadata or actor state."""

    acl: EffectiveACL
    objects: Mapping[str, PreparedObjectPlan]


def prepare_access_plan(plan: EffectiveAccessPlan) -> PreparedAccessPlan:
    return PreparedAccessPlan(
        plan.acl,
        MappingProxyType(
            {
                key: PreparedObjectPlan(
                    value.scopes,
                    value.read,
                    value.edit,
                    value.initial_values,
                    value.inverse_edit,
                    value.fields,
                    value.read_keys,
                    value.hidden_keys,
                )
                for key, value in plan.objects.items()
            }
        ),
    )


class _BoundObjects(Mapping[str, ObjectAccessPlan]):
    """One operation's lazy bindings; untouched objects need no row/field indexes."""

    def __init__(
        self,
        prepared: PreparedAccessPlan,
        definitions: Sequence[ObjectDefinition],
        graph: RelationGraph,
        actor_id: UUID,
        groups: tuple[UUID, ...],
    ) -> None:
        self._prepared = prepared
        self._definitions = definitions
        self._graph = graph
        self._actor_id = actor_id
        self._groups = groups
        self._bound: dict[str, ObjectAccessPlan] = {}

    def __len__(self) -> int:
        return len(self._definitions)

    def __iter__(self) -> Iterator[str]:
        return (item.key for item in self._definitions)

    def __getitem__(self, key: str) -> ObjectAccessPlan:
        cached = self._bound.get(key)
        if cached is not None:
            return cached
        value = self._prepared.objects[key]
        definition = self._graph.definition(key)
        bound = ObjectAccessPlan(
            definition,
            value.scopes,
            MappingProxyType(
                {
                    action: _visibility(
                        definition,
                        value.scopes[action],
                        self._graph,
                        self._actor_id,
                        self._groups,
                    )
                    for action in RECORD_ACTIONS
                }
            ),
            value.read,
            value.edit,
            value.initial_values,
            value.inverse_edit,
            value.fields,
            MappingProxyType(
                {field.key: field for field in readable_fields(definition)}
            ),
            value.read_keys,
            value.hidden_keys,
        )
        self._bound[key] = bound
        return bound


def bind_prepared_access_plan(  # noqa: PLR0913 - current authoritative binding
    prepared: PreparedAccessPlan,
    definitions: Sequence[ObjectDefinition],
    *,
    policy: PolicyState,
    graph: RelationGraph,
    actor_id: UUID,
    groups: tuple[UUID, ...],
) -> EffectiveAccessPlan:
    """Bind current metadata lazily; never merge or compile grants."""
    return EffectiveAccessPlan(
        replace(prepared.acl, source_policy=policy, policy_revision=policy.revision),
        _BoundObjects(prepared, definitions, graph, actor_id, groups),
        graph,
        actor_id,
        groups,
    )
