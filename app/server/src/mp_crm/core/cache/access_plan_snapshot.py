"""Inactive, versioned compact plan wire codec; cached bytes are not authority."""

import hashlib
import json
from collections.abc import Mapping
from dataclasses import dataclass, field
from types import MappingProxyType
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, ValidationError, field_validator

from mp_crm.core.access.access_plan import (
    EffectiveAccessPlan,
    FieldAccessPlan,
    PreparedAccessPlan,
    PreparedObjectPlan,
    compile_fields,
)
from mp_crm.core.access.effective_acl import (
    RECORD_ACTIONS,
    EffectiveACL,
    EffectiveObjectACL,
)
from mp_crm.core.access.models import PermissionScope, PolicyState, RecordAction
from mp_crm.core.cache.applied_domain import AppliedDomain
from mp_crm.core.cache.key import CacheKey
from mp_crm.records.field_catalogue import readable_fields
from mp_crm.records.models import ObjectDefinition
from mp_crm.records.selection import RowVisibility
from mp_crm.relations.graph import RelationGraph
from mp_crm.relations.models import RelationDefinition

type AccessSnapshotMode = Literal["ordinary", "reference", "self_profile"]


@dataclass(frozen=True, slots=True)
class AccessPlanCacheContext:
    """Authoritative inputs supplied by an owner, not recovered from Redis."""

    actor_id: UUID
    policy: PolicyState
    domain: AppliedDomain
    administrator: bool
    groups: tuple[UUID, ...] = ()
    mode: AccessSnapshotMode = "ordinary"
    reference_object: str | None = None
    graph: RelationGraph | None = field(default=None, repr=False)

    def __post_init__(self) -> None:
        if self.mode not in {"ordinary", "reference", "self_profile"}:
            message = "Unknown access snapshot mode"
            raise ValueError(message)
        if self.mode == "ordinary" and self.reference_object is not None:
            message = "Ordinary cache context cannot contain a reference grant"
            raise ValueError(message)
        if self.mode != "ordinary" and not self.reference_object:
            message = "Reference cache context requires its protected object"
            raise ValueError(message)
        if self.mode == "self_profile" and self.reference_object != "User":
            message = "Self-profile cache context is limited to User"
            raise ValueError(message)
        if len(set(self.groups)) != len(self.groups):
            message = "Cache context requires distinct group identities"
            raise ValueError(message)


class _WireModel(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)


class FieldSetSnapshot(_WireModel):
    representation: Literal["FULL", "ALL_EXCEPT", "ONLY", "NONE"]
    members: tuple[UUID, ...]


class RowTargetSnapshot(_WireModel):
    source_object: str
    relation_key: str
    relation_id: UUID
    target_ids: tuple[UUID, ...]


class RowVisibilitySnapshot(_WireModel):
    unrestricted: bool
    alternatives: tuple[RowTargetSnapshot, ...]


class ObjectPlanSnapshot(_WireModel):
    field_domain: tuple[UUID, ...]
    scopes: dict[RecordAction, PermissionScope]
    row_visibility: dict[RecordAction, RowVisibilitySnapshot]
    read: FieldSetSnapshot
    edit: FieldSetSnapshot
    initial_values: FieldSetSnapshot
    inverse_edit: FieldSetSnapshot
    acl_read: FieldSetSnapshot
    acl_edit: FieldSetSnapshot
    acl_initial_values: FieldSetSnapshot


class AccessPlanWireSnapshot(_WireModel):
    """Validated wire DTO. No method restores or executes cached grants."""

    format_version: Literal[2]
    kind: Literal["effective-access-plan"]
    proof: str
    objects: dict[str, ObjectPlanSnapshot]

    @field_validator("format_version", mode="before")
    @classmethod
    def _integer_version(cls, value: object) -> object:
        if type(value) is not int:
            message = "Cache wire format version must be an integer"
            raise ValueError(message)
        return value


def _proof(context: AccessPlanCacheContext) -> str:
    policy = context.policy
    graph = context.graph
    values = {
        "format": 2,
        "actor": str(context.actor_id),
        "policyRevision": policy.revision,
        "permissions": [
            (rule.object_key, rule.action, rule.scope, rule.field_key)
            for rule in policy.permissions
        ],
        "roles": [
            [
                (rule.object_key, rule.action, rule.scope, rule.field_key)
                for rule in role
            ]
            for role in policy.roles
        ],
        "sourceRevision": context.domain.source_revision,
        "identityRevision": context.domain.identity_revision,
        "administrator": context.administrator,
        "groups": sorted(str(group) for group in context.groups),
        "mode": context.mode,
        "referenceObject": context.reference_object,
        # Runtime compiler applicability can differ from the authoring snapshot.
        "applicability": [
            (
                definition.key,
                definition.archived,
                definition.owner_field,
                definition.group_field,
                [
                    (
                        item.key,
                        item.archived,
                        item.api_read,
                        item.api_write,
                        item.computed,
                        item.editability,
                    )
                    for item in sorted(
                        readable_fields(definition), key=lambda item: item.key
                    )
                ],
            )
            for definition in context.domain.definitions
        ],
        "graph": None
        if graph is None
        else sorted(
            (
                str(relation.id),
                relation.source.key,
                relation.spec.key,
                sorted(str(target.id) for target in relation.targets),
            )
            for relation in graph.all()
        ),
    }
    encoded = json.dumps(values, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def access_plan_snapshot_key(context: AccessPlanCacheContext) -> CacheKey:
    return CacheKey("effective-authorization", str(context.actor_id), _proof(context))


def _field_snapshot(
    value: FieldAccessPlan, domain: frozenset[UUID]
) -> FieldSetSnapshot:
    if value.domain != domain:
        message = "Compiled field domain disagrees with the authoritative context"
        raise ValueError(message)
    return FieldSetSnapshot(
        representation=value.representation,
        members=tuple(sorted(value.members, key=str)),
    )


def _visibility_snapshot(value: RowVisibility) -> RowVisibilitySnapshot:
    return RowVisibilitySnapshot(
        unrestricted=value.unrestricted,
        alternatives=tuple(
            RowTargetSnapshot(
                source_object=item.relation.source.key,
                relation_key=item.relation.spec.key,
                relation_id=item.relation.id,
                target_ids=item.target_ids,
            )
            for item in value.alternatives
        ),
    )


def encode_access_plan_snapshot(
    plan: EffectiveAccessPlan, context: AccessPlanCacheContext
) -> bytes:
    expected = {item.key: item for item in context.domain.definitions}
    if (
        plan.actor_id != context.actor_id
        or plan.acl.source_policy != context.policy
        or plan.acl.administrator != context.administrator
        or set(plan.groups) != set(context.groups)
        or plan.graph is not context.graph
        or set(plan.objects) != set(expected)
        or any(value.definition != expected[key] for key, value in plan.objects.items())
    ):
        message = "Plan does not match the authoritative cache context"
        raise ValueError(message)
    objects: dict[str, ObjectPlanSnapshot] = {}
    for key, value in plan.objects.items():
        acl = plan.acl.objects[key]
        domain = frozenset(item.id for item in readable_fields(expected[key]))
        write_domain = frozenset(item.id for item in expected[key].fields)
        if any(
            not ids <= domain
            for ids in (acl.read_fields, acl.edit_fields, acl.initial_value_fields)
        ):
            message = "Canonical ACL contains a foreign applied field identity"
            raise ValueError(message)
        objects[key] = ObjectPlanSnapshot(
            field_domain=tuple(sorted(domain, key=str)),
            scopes=dict(value.scopes),
            row_visibility={
                action: _visibility_snapshot(visibility)
                for action, visibility in value.row_visibility.items()
            },
            read=_field_snapshot(value.read, domain),
            edit=_field_snapshot(value.edit, write_domain),
            initial_values=_field_snapshot(value.initial_values, write_domain),
            inverse_edit=_field_snapshot(value.inverse_edit, write_domain),
            acl_read=_field_snapshot(compile_fields(domain, acl.read_fields), domain),
            acl_edit=_field_snapshot(compile_fields(domain, acl.edit_fields), domain),
            acl_initial_values=_field_snapshot(
                compile_fields(domain, acl.initial_value_fields), domain
            ),
        )
    snapshot = AccessPlanWireSnapshot(
        format_version=2,
        kind="effective-access-plan",
        proof=_proof(context),
        objects=objects,
    )
    if not _valid_sets(snapshot, context):
        message = "Plan cannot be represented as a valid cache snapshot"
        raise ValueError(message)
    return snapshot.model_dump_json().encode("utf-8")


def _valid_field_set(value: FieldSetSnapshot, domain: frozenset[UUID]) -> bool:
    members = frozenset(value.members)
    if len(members) != len(value.members) or not members <= domain:
        return False
    if value.representation in {"FULL", "NONE"}:
        return not members
    return bool(members) and members != domain


def _represented_ids(
    value: FieldSetSnapshot, domain: frozenset[UUID]
) -> frozenset[UUID]:
    members = frozenset(value.members)
    if value.representation == "FULL":
        return domain
    if value.representation == "ALL_EXCEPT":
        return domain - members
    return members if value.representation == "ONLY" else frozenset()


def _valid_object_sets(value: ObjectPlanSnapshot, definition: ObjectDefinition) -> bool:
    actions = set(RECORD_ACTIONS)
    domain = frozenset(item.id for item in readable_fields(definition))
    write_domain = frozenset(item.id for item in definition.fields)
    if (
        len(set(value.field_domain)) != len(value.field_domain)
        or frozenset(value.field_domain) != domain
        or set(value.scopes) != actions
        or set(value.row_visibility) != actions
    ):
        return False
    writes = (value.edit, value.initial_values, value.inverse_edit)
    if not _valid_field_set(value.read, domain) or not all(
        _valid_field_set(item, write_domain) for item in writes
    ):
        return False
    read = _represented_ids(value.read, domain)
    visible = frozenset(
        item.id
        for item in readable_fields(definition)
        if not item.archived and item.api_read
    )
    if not read <= visible or any(
        not _represented_ids(item, write_domain) <= read for item in writes
    ):
        return False
    if value.scopes["read"] == "denied" and read:
        return False
    acl_sets = (value.acl_read, value.acl_edit, value.acl_initial_values)
    return all(_valid_field_set(item, domain) for item in acl_sets)


def _valid_row_visibility(
    value: RowVisibilitySnapshot, relations: Mapping[UUID, RelationDefinition]
) -> bool:
    if value.unrestricted and value.alternatives:
        return False
    for target in value.alternatives:
        relation = relations.get(target.relation_id)
        if relation is None or (relation.source.key, relation.spec.key) != (
            target.source_object,
            target.relation_key,
        ):
            return False
    return True


def _valid_sets(
    snapshot: AccessPlanWireSnapshot, context: AccessPlanCacheContext
) -> bool:
    definitions = {item.key: item for item in context.domain.definitions}
    if set(snapshot.objects) != set(definitions):
        return False
    relations = (
        {} if context.graph is None else {item.id: item for item in context.graph.all()}
    )
    return all(
        _valid_object_sets(value, definitions[key])
        and all(
            _valid_row_visibility(item, relations)
            for item in value.row_visibility.values()
        )
        for key, value in snapshot.objects.items()
    )


def decode_access_plan_snapshot(
    payload: bytes | None, context: AccessPlanCacheContext
) -> AccessPlanWireSnapshot | None:
    """A miss preserves the authoritative path; a hit is still only wire data."""
    if payload is None:
        return None
    try:
        snapshot = AccessPlanWireSnapshot.model_validate_json(payload)
    except ValidationError:
        return None
    if snapshot.proof != _proof(context) or not _valid_sets(snapshot, context):
        return None
    return snapshot


def restore_prepared_access_plan(
    snapshot: AccessPlanWireSnapshot, context: AccessPlanCacheContext
) -> PreparedAccessPlan:
    """Restore a validated immutable template without invoking any compiler."""
    if snapshot.proof != _proof(context) or not _valid_sets(snapshot, context):
        message = "Prepared access snapshot does not match current authority"
        raise ValueError(message)
    objects: dict[str, PreparedObjectPlan] = {}
    grants: dict[str, EffectiveObjectACL] = {}
    for definition in context.domain.definitions:
        value = snapshot.objects[definition.key]
        domain = frozenset(value.field_domain)
        write_domain = frozenset(field.id for field in definition.fields)
        scopes = MappingProxyType(dict(value.scopes))
        fields = MappingProxyType(
            {field.key: field.id for field in readable_fields(definition)}
        )
        read = FieldAccessPlan(
            value.read.representation, domain, frozenset(value.read.members)
        )
        objects[definition.key] = PreparedObjectPlan(
            scopes,
            read,
            FieldAccessPlan(
                value.edit.representation, write_domain, frozenset(value.edit.members)
            ),
            FieldAccessPlan(
                value.initial_values.representation,
                write_domain,
                frozenset(value.initial_values.members),
            ),
            FieldAccessPlan(
                value.inverse_edit.representation,
                write_domain,
                frozenset(value.inverse_edit.members),
            ),
            fields,
            frozenset(key for key, identity in fields.items() if read.allows(identity)),
            frozenset(
                key for key, identity in fields.items() if not read.allows(identity)
            ),
        )
        grants[definition.key] = EffectiveObjectACL(
            scopes,
            _represented_ids(value.acl_read, domain),
            _represented_ids(value.acl_edit, domain),
            _represented_ids(value.acl_initial_values, domain),
        )
    return PreparedAccessPlan(
        EffectiveACL(
            context.policy.revision,
            MappingProxyType(grants),
            context.policy,
            context.administrator,
        ),
        MappingProxyType(objects),
    )
