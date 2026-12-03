"""Bounded authoritative policy inputs, batched by actor rather than N+1 reads."""

from dataclasses import dataclass
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from mp_crm.core.access.models import Permission, PolicyState
from mp_crm.core.cache.key import CacheKey
from mp_crm.core.cache.policy_inputs_snapshot import (
    PolicyInputsCacheContext,
    encode_policy_inputs,
    policy_inputs_key,
)
from mp_crm.orm.access.tables import AccessTables
from mp_crm.records.models import ObjectDefinition
from mp_crm.records.storage import identity_table, record_table


@dataclass(frozen=True, slots=True)
class PreparedPolicyInput:
    actor_id: UUID
    administrator: bool
    policy: PolicyState
    groups: tuple[UUID, ...]


_MAX_ACTORS = 128


async def policy_inputs_page(  # noqa: PLR0913 - explicit batch and authoritative context
    session: AsyncSession,
    tables: AccessTables,
    definitions: tuple[ObjectDefinition, ...],
    revision: int,
    schema_revision: int,
    *,
    after_id: UUID | None,
    limit: int,
) -> tuple[
    UUID | None, tuple[tuple[CacheKey, bytes], ...], tuple[PreparedPolicyInput, ...]
]:
    if not 1 <= limit <= _MAX_ACTORS:
        message = "Policy warm batch must contain 1 to 128 actors"
        raise ValueError(message)
    user_definition, group_definition, role_definition = definitions
    user, group, role = (record_table(item) for item in definitions)
    query = (
        select(user.c.record_id, user.c.isSystemAdministrator)
        .join(identity_table, identity_table.c.id == user.c.record_id)
        .where(
            identity_table.c.object_id == user_definition.id,
            identity_table.c.deleted_at.is_(None),
        )
        .order_by(user.c.record_id)
        .limit(limit)
    )
    if after_id is not None:
        query = query.where(user.c.record_id > after_id)
    actor_rows = tuple((await session.execute(query)).all())
    actors = tuple(row[0] for row in actor_rows)
    administrators = {row[0]: bool(row[1]) for row in actor_rows}
    if not actors:
        return None, (), ()
    group_identity = identity_table.alias("warm_group_identity")
    active_groups = (
        select(
            tables.group_members.c.target_id.label("actor_id"),
            group.c.record_id.label("group_id"),
        )
        .select_from(
            tables.group_members.join(
                group, group.c.record_id == tables.group_members.c.source_id
            ).join(group_identity, group_identity.c.id == group.c.record_id)
        )
        .where(
            tables.group_members.c.target_id.in_(actors),
            group.c.disabled.is_(False),
            group_identity.c.deleted_at.is_(None),
            group_identity.c.object_id == group_definition.id,
        )
    )
    groups_by_actor: dict[UUID, list[UUID]] = {actor: [] for actor in actors}
    for row in (await session.execute(active_groups)).mappings():
        groups_by_actor[row["actor_id"]].append(row["group_id"])
    active = active_groups.subquery()
    direct = select(
        tables.user_roles.c.source_id.label("actor_id"),
        tables.user_roles.c.target_id.label("role_id"),
    ).where(tables.user_roles.c.source_id.in_(actors))
    inherited = select(
        active.c.actor_id, tables.group_roles.c.target_id.label("role_id")
    ).join(tables.group_roles, tables.group_roles.c.source_id == active.c.group_id)
    memberships = direct.union(inherited).subquery()
    role_identity = identity_table.alias("warm_role_identity")
    permissions = tables.permissions
    rules = (
        select(memberships.c.actor_id, permissions)
        .select_from(
            memberships.join(role, role.c.record_id == memberships.c.role_id)
            .join(role_identity, role_identity.c.id == role.c.record_id)
            .join(permissions, permissions.c.role_id == role.c.record_id)
        )
        .where(
            role.c.disabled.is_(False),
            role_identity.c.deleted_at.is_(None),
            role_identity.c.object_id == role_definition.id,
        )
        .order_by(
            memberships.c.actor_id,
            permissions.c.role_id,
            permissions.c.object_key,
            permissions.c.field_key,
            permissions.c.action,
        )
    )
    by_actor: dict[UUID, dict[UUID, list[Permission]]] = {actor: {} for actor in actors}
    for row in (await session.execute(rules)).mappings():
        by_actor[row["actor_id"]].setdefault(row["role_id"], []).append(
            Permission(
                row["object_key"], row["action"], row["scope"], row["field_key"] or None
            )
        )
    entries: list[tuple[CacheKey, bytes]] = []
    inputs: list[PreparedPolicyInput] = []
    for actor in actors:
        roles = tuple(tuple(rules) for rules in by_actor[actor].values())
        policy = PolicyState(
            revision, tuple(rule for rules in roles for rule in rules), roles
        )
        inputs.append(
            PreparedPolicyInput(
                actor,
                administrators[actor],
                PolicyState(revision, ()) if administrators[actor] else policy,
                () if administrators[actor] else tuple(groups_by_actor[actor]),
            )
        )
        context = PolicyInputsCacheContext(actor, revision, schema_revision)
        entries.append(
            (
                policy_inputs_key(context),
                encode_policy_inputs(policy, tuple(groups_by_actor[actor]), context),
            )
        )
    return actors[-1], tuple(entries), tuple(inputs)
