"""SQLAlchemy persistence for security policy state and typed access bindings."""

import asyncio
import math
from collections.abc import Awaitable, Callable
from dataclasses import asdict, dataclass, field
from typing import cast
from uuid import UUID

from sqlalchemy import delete, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.engine import RowMapping

from mp_crm.core.access.errors import AccessSchemaError
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.models import (
    BindingKind,
    Permission,
    PermissionAction,
    PermissionScope,
    PolicyState,
)
from mp_crm.core.access.operation_state import (
    AccessOperationState,
    prepared_operation_state,
)
from mp_crm.core.cache.policy_inputs_snapshot import (
    PermissionWireSnapshot,
    PolicyInputsCacheContext,
    decode_policy_inputs,
    policy_inputs_key,
)
from mp_crm.core.cache.shared import SharedCache
from mp_crm.core.identity.user_state import blocked_at, is_administrator
from mp_crm.orm.access.operation_state import (
    ACCESS_GENERATION_KEY,
    invalidate_access_state,
)
from mp_crm.orm.access.policy_warming import PreparedPolicyInput, policy_inputs_page
from mp_crm.orm.access.tables import AccessTables, access_tables
from mp_crm.orm.cache_proof import current_cache_proof
from mp_crm.orm.calculations.locking import is_read_operation
from mp_crm.orm.execution.observer import action_change
from mp_crm.orm.transaction_info import set_transaction_info
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.models import ObjectDefinition
from mp_crm.records.registry import Registry
from mp_crm.records.storage import identity_table, objects_table, record_table


def _permission(row: RowMapping) -> Permission:
    return Permission(
        str(row["object_key"]),
        cast("PermissionAction", row["action"]),
        cast("PermissionScope", row["scope"]),
        str(row["field_key"]) or None,
    )


@dataclass(frozen=True, slots=True)
class _PolicyCacheConfiguration:
    cache: SharedCache
    ttl_seconds: float
    timeout_seconds: float


@dataclass(slots=True)
class _PolicyCacheAttempt:
    context: PolicyInputsCacheContext
    deadline: float
    fill_registered: bool = False


@dataclass(slots=True)
class _PolicyCacheOperation:
    schema_revision: int | None = None
    deadline: float | None = None
    attempts: dict[UUID, _PolicyCacheAttempt] = field(
        default_factory=dict[UUID, _PolicyCacheAttempt]
    )


@dataclass(frozen=True, slots=True)
class _AccessSnapshot:
    transaction: object
    schema_generation: object
    session_generation: object
    connection_generation: object
    state: AccessOperationState
    cache: _PolicyCacheOperation = field(default_factory=_PolicyCacheOperation)


_SNAPSHOT_KEY = "mp_crm_access_operation_snapshot"


class AccessRepository(IAccessRepository):
    def __init__(self, uow: SqlAlchemyUnitOfWork, registry: Registry) -> None:
        self._uow = uow
        self._registry = registry
        self._cache_configuration: _PolicyCacheConfiguration | None = None
        self._used = False
        self._warm_trigger: Callable[[], Awaitable[None]] | None = None

    def configure_policy_inputs_cache(
        self,
        cache: SharedCache,
        *,
        ttl_seconds: float,
        timeout_seconds: float,
        warm_trigger: Callable[[], Awaitable[None]] | None = None,
    ) -> None:
        """Opt in once at composition time, before any repository use."""
        if self._used or self._cache_configuration is not None:
            message = "Policy input cache must be configured once before repository use"
            raise RuntimeError(message)
        if any(
            not math.isfinite(value) or value <= 0
            for value in (ttl_seconds, timeout_seconds)
        ):
            message = "Policy input cache durations must be finite and positive"
            raise ValueError(message)
        self._warm_trigger = warm_trigger
        self._cache_configuration = _PolicyCacheConfiguration(
            cache, ttl_seconds, timeout_seconds
        )

    async def operation_state(self) -> AccessOperationState:
        ready = prepared_operation_state()
        if ready is not None:
            return ready
        return (await self._operation_snapshot()).state

    async def _operation_snapshot(self) -> _AccessSnapshot:
        self._used = True
        session = self._uow.session  # Validates transaction lifetime and owning task.
        connection = await session.connection()
        transaction = session.sync_session.get_transaction()
        schema_generation = self._registry.generation(connection)
        session_generation = session.info.get(ACCESS_GENERATION_KEY)
        connection_generation = connection.info.get(ACCESS_GENERATION_KEY)
        cached = session.info.get(_SNAPSHOT_KEY)
        if (
            isinstance(cached, _AccessSnapshot)
            and cached.transaction is transaction
            and cached.schema_generation is schema_generation
            and cached.session_generation is session_generation
            and cached.connection_generation is connection_generation
        ):
            return cached
        state = AccessOperationState()
        snapshot = _AccessSnapshot(
            transaction,
            schema_generation,
            session_generation,
            connection_generation,
            state,
        )
        set_transaction_info(session, _SNAPSHOT_KEY, snapshot)
        return snapshot

    async def definition(self, key: str) -> ObjectDefinition:
        ready = prepared_operation_state()
        if ready is not None:
            for definition in ready.definitions or ():
                if definition.key == key:
                    return definition
            message = "Requested metadata is not in the prepared access publication"
            raise AccessSchemaError(message)
        self._used = True
        return await self._registry.get(self._uow.session, key)

    async def definitions(self) -> tuple[ObjectDefinition, ...]:
        ready = prepared_operation_state()
        if ready is not None:
            if ready.definitions is None:
                message = "Prepared metadata is unavailable"
                raise AccessSchemaError(message)
            return ready.definitions
        self._used = True
        return tuple(await self._registry.all(self._uow.session))

    async def member_groups(self, user_id: UUID) -> tuple[UUID, ...]:
        table = (await self._tables()).group_members
        rows = await self._uow.session.execute(
            select(table.c.source_id).where(table.c.target_id == user_id)
        )
        return tuple(rows.scalars())

    async def active_groups(self, user_id: UUID) -> tuple[UUID, ...]:
        state = await self.operation_state()
        if user_id in state.groups:
            return state.groups[user_id]
        if prepared_operation_state() is not None:
            message = "Prepared actor groups are unavailable"
            raise AccessSchemaError(message)
        tables = await self._tables()
        definition = await self.definition("Group")
        group = await self._registry.table(self._uow.session, definition)
        result = await self._uow.session.execute(
            select(group.c.record_id)
            .select_from(
                group.join(
                    identity_table, identity_table.c.id == group.c.record_id
                ).join(
                    tables.group_members,
                    tables.group_members.c.source_id == group.c.record_id,
                )
            )
            .where(
                tables.group_members.c.target_id == user_id,
                group.c.disabled.is_(False),
                identity_table.c.deleted_at.is_(None),
                identity_table.c.object_id == definition.id,
            )
        )
        state.groups[user_id] = tuple(result.scalars())
        return state.groups[user_id]

    async def _tables(self) -> AccessTables:
        definitions = [await self.definition(key) for key in ("User", "Group", "Role")]
        user, group, role = [
            await self._registry.table(self._uow.session, definition)
            for definition in definitions
        ]
        cached = user.info.get("mp_crm_access_query_tables")
        if isinstance(cached, AccessTables):
            return cached
        tables = access_tables(user, group, role, objects_table)
        # Keep structural reuse with the existing applied transaction owner;
        # policy/group/session values retain their separate freshness checks.
        user.info["mp_crm_access_query_tables"] = tables
        return tables

    async def revision(self) -> int:
        ready = prepared_operation_state()
        if ready is not None:
            if ready.policy_revision is None:
                message = "Prepared policy revision is unavailable"
                raise AccessSchemaError(message)
            return ready.policy_revision
        snapshot = await self._operation_snapshot()
        state = snapshot.state
        if state.policy_revision is not None:
            return state.policy_revision
        proof = current_cache_proof(self._uow.session)
        if proof is not None:
            state.policy_revision = proof.policy_revision
            snapshot.cache.schema_revision = proof.access_schema_revision
            return state.policy_revision
        table = (await self._tables()).marker
        cache_read = self._cache_configuration is not None and is_read_operation(
            self._uow.session
        )
        columns = [table.c.policy_revision]
        if cache_read:
            columns.append(table.c.schema_revision)
        result = await self._uow.session.execute(
            select(*columns).where(table.c.singleton.is_(True))
        )
        row = result.mappings().one_or_none()
        if row is None:
            message = "Access schema has not been installed"
            raise AccessSchemaError(message)
        state.policy_revision = int(row["policy_revision"])
        if cache_read:
            snapshot.cache.schema_revision = int(row["schema_revision"])
        return state.policy_revision

    async def _try_policy_cache(self, user_id: UUID) -> PolicyState | None:
        configuration = self._cache_configuration
        if configuration is None or not is_read_operation(self._uow.session):
            return None
        snapshot = await self._operation_snapshot()
        actor = snapshot.state.accounts.get(user_id)
        if (
            actor is None
            or actor.deleted_at is not None
            or blocked_at(actor) is not None
            or is_administrator(actor)
            or user_id in snapshot.cache.attempts
        ):
            return None
        revision = await self.revision()
        schema_revision = snapshot.cache.schema_revision
        if schema_revision is None:
            return None
        context = PolicyInputsCacheContext(user_id, revision, schema_revision)
        now = asyncio.get_running_loop().time()
        if snapshot.cache.deadline is None:
            snapshot.cache.deadline = now + configuration.timeout_seconds
        attempt = _PolicyCacheAttempt(context, snapshot.cache.deadline)
        snapshot.cache.attempts[user_id] = attempt
        if now >= attempt.deadline:
            return None
        try:
            async with asyncio.timeout_at(attempt.deadline):
                payload = await configuration.cache.get(policy_inputs_key(context))
        except TimeoutError:
            payload = None
        wire = decode_policy_inputs(payload, context)
        # This owner always produces explicit role tuples for nonempty rules.
        # Context/shape validation assumes the configured Redis is trusted
        # infrastructure; it does not authenticate arbitrarily forged grants.
        if (
            wire is None
            or (wire.permissions and not wire.roles)
            or any(not role for role in wire.roles)
        ):
            return None

        def permission(rule: PermissionWireSnapshot) -> Permission:
            # The codec has validated the strict rule DTO, without compiling it.
            return Permission(rule.object_key, rule.action, rule.scope, rule.field_key)

        policy = PolicyState(
            revision,
            tuple(permission(rule) for rule in wire.permissions),
            tuple(tuple(permission(rule) for rule in role) for role in wire.roles),
        )
        snapshot.state.policies[user_id] = policy
        snapshot.state.groups[user_id] = wire.active_groups
        attempt.fill_registered = True
        return policy

    async def warm_policy_inputs_page(
        self,
        after_id: UUID | None = None,
        *,
        limit: int = 128,
        consume: Callable[[tuple[PreparedPolicyInput, ...]], None] | None = None,
    ) -> UUID | None:
        configuration = self._cache_configuration
        if configuration is None:
            return None
        revision = await self.revision()
        snapshot = await self._operation_snapshot()
        schema_revision = snapshot.cache.schema_revision
        if schema_revision is None:
            return None
        definitions = tuple(
            [await self.definition(key) for key in ("User", "Group", "Role")]
        )
        cursor, entries, inputs = await policy_inputs_page(
            self._uow.session,
            await self._tables(),
            definitions,
            revision,
            schema_revision,
            after_id=after_id,
            limit=limit,
        )

        if consume is not None:
            consume(inputs)

        async def fill() -> None:
            try:
                async with asyncio.timeout(configuration.timeout_seconds):
                    for key, payload in entries:
                        await configuration.cache.put(
                            key, payload, ttl_seconds=configuration.ttl_seconds
                        )
            except TimeoutError:
                return

        self._uow.defer_after_success(fill)
        return cursor

    async def advance_revision(self) -> int:
        table = (await self._tables()).marker
        result = await self._uow.session.execute(
            update(table)
            .where(table.c.singleton.is_(True))
            .values(policy_revision=table.c.policy_revision + 1)
            .returning(table.c.policy_revision),
        )
        revision = int(result.scalar_one())
        invalidate_access_state(self._uow.session)
        trigger = self._warm_trigger
        marker = "mp_crm_policy_warm_registered"
        if trigger is not None and not self._uow.session.info.get(marker):
            set_transaction_info(self._uow.session, marker, revision)

            async def schedule() -> None:
                await trigger()

            self._uow.defer_after_success(schedule)
        return revision

    async def role_policy(self, role_id: UUID) -> tuple[Permission, ...]:
        table = (await self._tables()).permissions
        rows = await self._uow.session.execute(
            select(table)
            .where(table.c.role_id == role_id)
            .order_by(table.c.object_key, table.c.field_key, table.c.action),
        )
        return tuple(_permission(row) for row in rows.mappings())

    async def replace_policy(
        self, role_id: UUID, rules: tuple[Permission, ...]
    ) -> None:
        previous = await self.role_policy(role_id)
        table = (await self._tables()).permissions
        await self._uow.session.execute(delete(table).where(table.c.role_id == role_id))
        if rules:
            await self._uow.session.execute(
                table.insert(),
                [
                    {
                        "role_id": role_id,
                        "object_key": rule.object_key,
                        "field_key": rule.field_key or "",
                        "action": rule.action,
                        "scope": rule.scope,
                    }
                    for rule in rules
                ],
            )
        if previous != rules:
            invalidate_access_state(self._uow.session)
            action_change(
                self._uow.session,
                "access.policy",
                "Role",
                role_id,
                {
                    "before": [asdict(item) for item in previous],
                    "after": [asdict(item) for item in rules],
                },
            )

    async def bindings(self, kind: BindingKind, source_id: UUID) -> tuple[UUID, ...]:
        table = (await self._tables()).binding(kind)
        rows = await self._uow.session.execute(
            select(table.c.target_id)
            .where(table.c.source_id == source_id)
            .order_by(table.c.target_id),
        )
        return tuple(rows.scalars())

    async def bindings_many(
        self, kind: BindingKind, source_ids: tuple[UUID, ...], *, reverse: bool = False
    ) -> dict[UUID, tuple[UUID, ...]]:
        if not source_ids:
            return {}
        table = (await self._tables()).binding(kind)
        source, target = (
            (table.c.target_id, table.c.source_id)
            if reverse
            else (table.c.source_id, table.c.target_id)
        )
        rows = await self._uow.session.execute(
            select(source, target)
            .where(source.in_(source_ids))
            .order_by(source, target)
        )
        result: dict[UUID, list[UUID]] = {key: [] for key in source_ids}
        for key, value in rows:
            result[key].append(value)
        return {key: tuple(values) for key, values in result.items()}

    async def set_binding(
        self,
        kind: BindingKind,
        source_id: UUID,
        target_id: UUID,
        *,
        enabled: bool,
    ) -> bool:
        table = (await self._tables()).binding(kind)
        if enabled:
            statement = (
                insert(table)
                .values(source_id=source_id, target_id=target_id)
                .on_conflict_do_nothing(
                    index_elements=[table.c.source_id, table.c.target_id],
                )
                .returning(table.c.source_id)
            )
        else:
            statement = (
                delete(table)
                .where(
                    table.c.source_id == source_id,
                    table.c.target_id == target_id,
                )
                .returning(table.c.source_id)
            )
        result = await self._uow.session.execute(statement)
        changed = result.scalar_one_or_none() is not None
        if changed:
            invalidate_access_state(self._uow.session)
            source_key = "User" if kind == "user_role" else "Group"
            action_change(
                self._uow.session,
                "access.binding",
                source_key,
                source_id,
                {"kind": kind, "targetId": str(target_id), "enabled": enabled},
            )
        return changed

    async def effective_policy(self, user_id: UUID) -> PolicyState:
        state = await self.operation_state()
        if user_id in state.policies:
            return state.policies[user_id]
        if prepared_operation_state() is not None:
            message = "Prepared actor policy is unavailable"
            raise AccessSchemaError(message)
        cached = await self._try_policy_cache(user_id)
        if cached is not None:
            return cached
        tables = await self._tables()
        group_definition, role_definition = [
            await self.definition(key) for key in ("Group", "Role")
        ]
        group, role = record_table(group_definition), record_table(role_definition)
        group_identity = identity_table.alias("access_group_identity")
        role_identity = identity_table.alias("access_role_identity")
        direct = select(tables.user_roles.c.target_id).where(
            tables.user_roles.c.source_id == user_id
        )
        inherited = (
            select(tables.group_roles.c.target_id)
            .select_from(
                tables.group_roles.join(
                    tables.group_members,
                    tables.group_members.c.source_id == tables.group_roles.c.source_id,
                )
                .join(group, group.c.record_id == tables.group_roles.c.source_id)
                .join(group_identity, group_identity.c.id == group.c.record_id)
            )
            .where(
                tables.group_members.c.target_id == user_id,
                group.c.disabled.is_(False),
                group_identity.c.object_id == group_definition.id,
                group_identity.c.deleted_at.is_(None),
            )
        )
        active_roles = (
            select(role.c.record_id)
            .select_from(
                role.join(role_identity, role_identity.c.id == role.c.record_id)
            )
            .where(
                role.c.record_id.in_(direct.union(inherited)),
                role.c.disabled.is_(False),
                role_identity.c.object_id == role_definition.id,
                role_identity.c.deleted_at.is_(None),
            )
        )
        rows = await self._uow.session.execute(
            select(tables.permissions).where(
                tables.permissions.c.role_id.in_(active_roles)
            ),
        )
        role_rules: dict[UUID, list[Permission]] = {}
        for row in rows.mappings():
            role_rules.setdefault(row["role_id"], []).append(_permission(row))
        policy = PolicyState(
            await self.revision(),
            tuple(rule for rules in role_rules.values() for rule in rules),
            tuple(tuple(rules) for rules in role_rules.values()),
        )
        state.policies[user_id] = policy
        return policy
