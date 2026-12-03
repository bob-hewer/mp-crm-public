"""Canonical additive grants, before choosing an execution representation."""

from __future__ import annotations

from dataclasses import dataclass, replace
from dataclasses import field as dataclass_field
from functools import lru_cache
from types import MappingProxyType
from typing import TYPE_CHECKING, get_args

from mp_crm.core.access.administration import permits
from mp_crm.core.access.models import RecordAction
from mp_crm.records.field_catalogue import readable_fields
from mp_crm.records.task_context import TASK_OBJECTS

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence
    from uuid import UUID

    from mp_crm.core.access.models import Permission, PermissionScope, PolicyState
    from mp_crm.records.models import ObjectDefinition


RECORD_ACTIONS: tuple[RecordAction, ...] = get_args(RecordAction.__value__)
_MAX_CACHED_OBJECTS = 256
_MAX_CACHED_FIELDS = 4096
_MAX_CACHED_RULES = 4096
_SCOPE_RANK = {"own": 1, "group": 2, "all": 3}
type _RuleIndex = dict[tuple[str, str], dict[str | None, tuple[str, ...]]]


@dataclass(frozen=True, slots=True)
class EffectiveObjectACL:
    """Final grants; initialization is applicability of Edit to record Create."""

    scopes: Mapping[RecordAction, PermissionScope]
    read_fields: frozenset[UUID]
    edit_fields: frozenset[UUID]
    initial_value_fields: frozenset[UUID]


@dataclass(frozen=True, slots=True)
class EffectiveACL:
    policy_revision: int
    objects: Mapping[str, EffectiveObjectACL]
    source_policy: PolicyState = dataclass_field(repr=False, compare=False)
    administrator: bool = False


@dataclass(frozen=True, slots=True)
class _GrantDomain:
    """Only immutable inputs consumed by the canonical grant merge."""

    key: str
    owner_field: str | None
    group_field: str | None
    fields: tuple[tuple[str, UUID], ...]


def _index(rules: tuple[Permission, ...]) -> _RuleIndex:
    values: dict[tuple[str, str], dict[str | None, list[str]]] = {}
    for rule in rules:
        values.setdefault((rule.object_key, rule.action), {}).setdefault(
            rule.field_key, []
        ).append(rule.scope)
    return {
        key: {field: tuple(scopes) for field, scopes in fields.items()}
        for key, fields in values.items()
    }


def _matching(
    index: _RuleIndex, object_key: str, action: str, field: str | None = None
) -> tuple[str, ...]:
    return tuple(
        scope
        for key in {object_key, "*"}
        for operation in {action, "*"}
        for scope in index.get((key, operation), {}).get(field, ())
    )


def _scope(
    index: _RuleIndex, definition: _GrantDomain, action: RecordAction
) -> PermissionScope:
    scopes = tuple(
        scope for scope in _matching(index, definition.key, action) if scope != "denied"
    )
    # Preserve fail-closed behavior for invalid persisted values, too.
    if not scopes or any(scope not in _SCOPE_RANK for scope in scopes):
        return "denied"
    result = max(scopes, key=lambda scope: _SCOPE_RANK[scope])
    if (result == "own" and definition.owner_field is None) or (
        result == "group" and definition.group_field is None
    ):
        return "denied"
    if result == "all":
        return "all"
    if result == "group":
        return "group"
    return "own"


def _field_grants(
    roles: tuple[_RuleIndex, ...],
    object_key: str,
    fields: dict[str, UUID],
    domain: frozenset[UUID],
    action: str,
) -> frozenset[UUID]:
    effective: set[UUID] = set()
    for role in roles:
        inherits = any(
            scope in _SCOPE_RANK for scope in _matching(role, object_key, action)
        )
        grants: set[UUID] = set(domain) if inherits else set()
        explicit: dict[str, list[str]] = {}
        for key in {object_key, "*"}:
            for operation in {"update" if action == "create" else action, "*"}:
                for field, scopes in role.get((key, operation), {}).items():
                    if field is not None and field in fields:
                        explicit.setdefault(field, []).extend(scopes)
        for field, scopes in explicit.items():
            if "all" in scopes:
                grants.add(fields[field])
            else:
                grants.discard(fields[field])
        effective.update(grants)
        if len(effective) == len(domain):
            return domain
    return frozenset(effective)


def merge_effective_acl(
    policy: PolicyState,
    definitions: Sequence[ObjectDefinition],
    *,
    administrator: bool = False,
) -> EffectiveACL:
    """Resolve role-local inheritance, OR grants, then retain canonical allow sets.

    No individual role is compiled into a plan. The flattened rules remain the
    authoritative input for ordered object scopes, matching RecordDecision.
    """
    domain = tuple(
        _GrantDomain(
            definition.key,
            definition.owner_field,
            definition.group_field,
            tuple((field.key, field.id) for field in readable_fields(definition)),
        )
        for definition in definitions
    )
    # Fresh authoritative inputs are still read by RecordAuthorization. Neither
    # a revision alone nor an actor ID proves equivalent grants. Keep all role
    # boundaries and applied field identities in this pure computation key.
    # Large domains remain supported without retaining unbounded cache entries.
    bounded = (
        len(domain) <= _MAX_CACHED_OBJECTS
        and sum(len(item.fields) for item in domain) <= _MAX_CACHED_FIELDS
        and len(policy.permissions) + sum(map(len, policy.roles)) <= _MAX_CACHED_RULES
    )
    merge = _cached_merge if bounded else _merge
    cached = merge(policy, domain, administrator=administrator)
    # Grants may be shared across equal policies, but each plan must carry the
    # current authoritative policy instance used by RecordDecision.
    return (
        cached
        if cached.source_policy is policy
        else replace(cached, source_policy=policy)
    )


def _merge(
    policy: PolicyState,
    definitions: tuple[_GrantDomain, ...],
    *,
    administrator: bool,
) -> EffectiveACL:
    combined = _index(policy.permissions)
    roles = tuple(_index(rules) for rules in (policy.roles or (policy.permissions,)))
    objects: dict[str, EffectiveObjectACL] = {}
    crm = administrator or permits(policy, "crm", "read")
    tasks = crm or permits(policy, "tasks", "read")
    for definition in definitions:
        if definition.key not in {"User", "Group", "Role"} and not (
            tasks if definition.key in TASK_OBJECTS else crm
        ):
            objects[definition.key] = EffectiveObjectACL(
                MappingProxyType(dict.fromkeys(RECORD_ACTIONS, "denied")),
                frozenset(),
                frozenset(),
                frozenset(),
            )
            continue
        fields = dict(definition.fields)
        domain = frozenset(fields.values())
        scopes: dict[RecordAction, PermissionScope] = {
            action: "all" if administrator else _scope(combined, definition, action)
            for action in RECORD_ACTIONS
        }
        grants = {
            action: domain
            if administrator
            else _field_grants(roles, definition.key, fields, domain, action)
            for action in ("read", "update", "create")
        }
        if definition.key == "Task":
            legacy = fields.get("description")
            markdown = fields.get("descriptionMarkdown")
            if legacy is not None and markdown is not None:
                # Converting a description must preserve its existing grants.
                grants = {
                    action: allowed if legacy in allowed else allowed - {markdown}
                    for action, allowed in grants.items()
                }
        objects[definition.key] = EffectiveObjectACL(
            MappingProxyType(scopes),
            grants["read"],
            grants["update"],
            grants["create"],
        )
    return EffectiveACL(
        policy.revision, MappingProxyType(objects), policy, administrator
    )


# Values contain only frozen grants and immutable policy inputs, never mutable
# metadata, row visibility, records, sessions or credentials. LRU also bounds
# retention of old revisions; another process recomputes from its fresh inputs.
_cached_merge = lru_cache(maxsize=32)(_merge)
