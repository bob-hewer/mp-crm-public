"""Inactive base-policy wire codec; a matching cache copy is not authority."""

import hashlib
import json
from dataclasses import dataclass
from typing import Annotated, Literal, Self
from uuid import UUID

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    ValidationError,
    field_validator,
    model_validator,
)

from mp_crm.core.access.effective_acl import RECORD_ACTIONS
from mp_crm.core.access.models import (
    Permission,
    PermissionAction,
    PermissionScope,
    PolicyState,
)
from mp_crm.core.cache.key import CacheKey


@dataclass(frozen=True, slots=True)
class PolicyInputsCacheContext:
    """Current actor and PostgreSQL marker supplied by the future source owner."""

    actor_id: UUID
    policy_revision: int
    schema_revision: int

    def __post_init__(self) -> None:
        _uuid(self.actor_id)
        for revision in (self.policy_revision, self.schema_revision):
            if type(revision) is not int or revision < 1:
                message = "Policy input revisions must be positive integers"
                raise ValueError(message)


class _WireModel(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)


class PermissionWireSnapshot(_WireModel):
    object_key: Annotated[str, Field(min_length=1, max_length=63)]
    action: PermissionAction
    scope: PermissionScope
    field_key: Annotated[str, Field(min_length=1, max_length=63)] | None = None

    @model_validator(mode="after")
    def _stored_rule_shape(self) -> Self:
        # The current storage owner accepts only Read/Edit on a field. No
        # applied-domain or authorization decision is reconstructed here.
        if self.action not in (*RECORD_ACTIONS, "*") or (
            self.field_key is not None and self.action not in {"read", "update"}
        ):
            message = "Unsupported stored permission action"
            raise ValueError(message)
        if (
            self.field_key is not None or self.action == "assign"
        ) and self.scope not in {"all", "denied"}:
            message = "Field and assignment rules support only all/denied"
            raise ValueError(message)
        return self


class PolicyInputsWireSnapshot(_WireModel):
    """Source DTO only; no method hydrates, merges or executes permissions."""

    format_version: Literal[1]
    kind: Literal["base-policy-inputs"]
    proof: Annotated[
        str, Field(min_length=64, max_length=64, pattern=r"^[0-9a-f]{64}$")
    ]
    actor_id: UUID
    policy_revision: Annotated[int, Field(gt=0)]
    schema_revision: Annotated[int, Field(gt=0)]
    permissions: tuple[PermissionWireSnapshot, ...]
    roles: tuple[tuple[PermissionWireSnapshot, ...], ...]
    active_groups: tuple[UUID, ...]

    @field_validator(
        "format_version", "policy_revision", "schema_revision", mode="before"
    )
    @classmethod
    def _integer_revision(cls, value: object) -> object:
        if type(value) is not int:
            message = "Policy wire versions and revisions must be integers"
            raise ValueError(message)
        return value

    @model_validator(mode="after")
    def _source_shape(self) -> Self:
        # PolicyState deliberately supports roles=() as its implicit single-role
        # fallback. Preserve it literally instead of inventing explicit roles.
        if self.roles and self.permissions != tuple(
            permission for role in self.roles for permission in role
        ):
            message = "Flattened permissions do not match explicit role rules"
            raise ValueError(message)
        if len(set(self.active_groups)) != len(
            self.active_groups
        ) or self.active_groups != tuple(sorted(self.active_groups)):
            message = "Active group identities must be distinct and sorted"
            raise ValueError(message)
        return self


def _proof(context: PolicyInputsCacheContext) -> str:
    payload = json.dumps(
        {
            "format": 1,
            "kind": "base-policy-inputs",
            "actor": str(context.actor_id),
            "policyRevision": context.policy_revision,
            "schemaRevision": context.schema_revision,
        },
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha256(payload.encode()).hexdigest()


def policy_inputs_key(context: PolicyInputsCacheContext) -> CacheKey:
    return CacheKey(
        "effective-authorization", f"policy-inputs:{context.actor_id}", _proof(context)
    )


def _permission(rule: Permission) -> PermissionWireSnapshot:
    return PermissionWireSnapshot(
        object_key=rule.object_key,
        action=rule.action,
        scope=rule.scope,
        field_key=rule.field_key,
    )


def _uuid(value: object) -> UUID:
    if not isinstance(value, UUID):
        message = "Policy inputs require UUID actor and group identities"
        raise TypeError(message)
    return value


def encode_policy_inputs(
    policy: PolicyState,
    groups: tuple[UUID, ...],
    context: PolicyInputsCacheContext,
) -> bytes:
    if type(policy.revision) is not int or policy.revision != context.policy_revision:
        message = "Policy revision does not match its current source context"
        raise ValueError(message)
    snapshot = PolicyInputsWireSnapshot(
        format_version=1,
        kind="base-policy-inputs",
        proof=_proof(context),
        actor_id=context.actor_id,
        policy_revision=policy.revision,
        schema_revision=context.schema_revision,
        permissions=tuple(_permission(rule) for rule in policy.permissions),
        roles=tuple(tuple(_permission(rule) for rule in role) for role in policy.roles),
        active_groups=tuple(sorted(_uuid(group) for group in groups)),
    )
    return snapshot.model_dump_json().encode()


def decode_policy_inputs(
    payload: bytes | None, context: PolicyInputsCacheContext
) -> PolicyInputsWireSnapshot | None:
    if payload is None:
        return None
    try:
        snapshot = PolicyInputsWireSnapshot.model_validate_json(payload)
    except ValidationError:
        return None
    if (
        snapshot.proof != _proof(context)
        or snapshot.actor_id != context.actor_id
        or snapshot.policy_revision != context.policy_revision
        or snapshot.schema_revision != context.schema_revision
    ):
        return None
    return snapshot
