"""Resolve current user state and current role rules inside the caller's UoW."""

from __future__ import annotations

from dataclasses import replace
from typing import TYPE_CHECKING, cast
from uuid import UUID  # noqa: TC003 - runtime annotation resolution

from mp_crm.core.access.access_plan import (
    PreparedAccessPlan,
    bind_prepared_access_plan,
    compile_access_plan,
    prepare_access_plan,
)
from mp_crm.core.access.administration import permits
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.effective_acl import merge_effective_acl
from mp_crm.core.access.errors import AccessDeniedError, AccessSchemaError
from mp_crm.core.access.i_access_repository import IAccessRepository  # noqa: TC001
from mp_crm.core.access.models import Permission, PolicyState
from mp_crm.core.access.operation_state import account_in_operation
from mp_crm.core.cache.access_plan_snapshot import (
    AccessPlanCacheContext,
    access_plan_snapshot_key,
    encode_access_plan_snapshot,
)
from mp_crm.core.cache.applied_domain import applied_domain
from mp_crm.core.execution.profiling import measured
from mp_crm.core.identity.i_account_lookup import IAccountLookup  # noqa: TC001
from mp_crm.core.identity.user_state import blocked_at, is_administrator
from mp_crm.records.schema_plan import identity_digest, source_digest
from mp_crm.relations.graph import RelationGraph

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Sequence

    from mp_crm.core.access.access_plan import EffectiveAccessPlan
    from mp_crm.core.access.operation_state import AccessOperationState
    from mp_crm.core.cache.key import CacheKey
    from mp_crm.records.models import ObjectDefinition


class RecordAuthorization:
    def __init__(
        self,
        accounts: IAccountLookup,
        repository: IAccessRepository,
    ) -> None:
        self._accounts = accounts
        self._repository = repository
        self._ready: dict[tuple[object, ...], PreparedAccessPlan] = {}
        self._reusable: dict[tuple[object, ...], PreparedAccessPlan] = {}
        self._await_ready: Callable[[], Awaitable[None]] | None = None
        self._domain_key: Callable[[], tuple[str, str] | None] | None = None

    def configure_prepared_access(
        self,
        await_ready: Callable[[], Awaitable[None]],
        *,
        domain_key: Callable[[], tuple[str, str] | None] | None = None,
    ) -> None:
        self._await_ready = await_ready
        self._domain_key = domain_key

    def _ready_key(  # noqa: PLR0913 - exact publication proof components
        self,
        actor_id: UUID,
        policy: PolicyState,
        administrator: bool,  # noqa: FBT001 - internal immutable input
        groups: tuple[UUID, ...],
        definitions: Sequence[ObjectDefinition],
        granted_key: str | None,
    ) -> tuple[object, ...]:
        return (
            actor_id,
            (
                policy.revision,
                frozenset(policy.permissions),
                frozenset(frozenset(role) for role in policy.roles),
            ),
            administrator,
            tuple(sorted(groups)),
            granted_key,
            (self._domain_key() if self._domain_key is not None else None)
            or (source_digest(definitions), identity_digest(definitions)),
        )

    def warm_prepared_actor(  # noqa: PLR0913 - prepared batch inputs
        self,
        target: dict[tuple[object, ...], PreparedAccessPlan],
        actor_id: UUID,
        policy: PolicyState,
        administrator: bool,  # noqa: FBT001 - internal immutable input
        groups: tuple[UUID, ...],
        definitions: Sequence[ObjectDefinition],
    ) -> tuple[tuple[CacheKey, bytes], ...]:
        entries: list[tuple[CacheKey, bytes]] = []
        domain = applied_domain(definitions)
        graph = RelationGraph(definitions)
        # Protected reference and self-profile User share the same final grant.
        for granted_key in (None, "User", "Group", "Role"):
            effective = policy
            if granted_key is not None:
                grant = Permission(granted_key, "read", "all")
                effective = replace(
                    policy,
                    permissions=(*policy.permissions, grant),
                    roles=(*policy.roles, (grant,)),
                )
            reuse_key = self._ready_key(
                actor_id,
                replace(effective, revision=0),
                administrator,
                groups,
                definitions,
                granted_key,
            )
            previous = self._reusable.get(reuse_key)
            if previous is None:
                canonical = merge_effective_acl(
                    effective, definitions, administrator=administrator
                )
                plan = compile_access_plan(
                    canonical,
                    definitions,
                    graph=graph,
                    actor_id=actor_id,
                    groups=groups,
                )
            else:
                plan = bind_prepared_access_plan(
                    previous,
                    definitions,
                    policy=effective,
                    graph=graph,
                    actor_id=actor_id,
                    groups=groups,
                )
            prepared = prepare_access_plan(plan)
            context = AccessPlanCacheContext(
                actor_id,
                effective,
                domain,
                administrator,
                groups,
                "ordinary" if granted_key is None else "reference",
                granted_key,
                graph,
            )
            entries.append(
                (
                    access_plan_snapshot_key(context),
                    encode_access_plan_snapshot(plan, context),
                )
            )
            if granted_key == "User":
                profile_context = replace(context, mode="self_profile")
                entries.append(
                    (
                        access_plan_snapshot_key(profile_context),
                        encode_access_plan_snapshot(plan, profile_context),
                    )
                )
            target[
                self._ready_key(
                    actor_id, effective, administrator, groups, definitions, granted_key
                )
            ] = prepared

        return tuple(entries)

    def publish_prepared_access(
        self, ready: dict[tuple[object, ...], PreparedAccessPlan]
    ) -> None:
        self._ready = dict(ready)
        self._reusable = {
            (key[0], (0, *cast("tuple[object, ...]", key[1])[1:]), *key[2:]): value
            for key, value in ready.items()
        }

    @measured("acl")
    async def resolve(
        self,
        actor_id: UUID,
        object_key: str,
        *,
        reference: bool = False,
        self_profile: bool = False,
    ) -> RecordDecision:
        # Same lock/order used by account and access-configuration commands.
        # No rules are trusted from JSON, session snapshots or caller-supplied flags.
        state, actor = await account_in_operation(
            actor_id, self._accounts, self._repository
        )
        if (
            actor is None
            or actor.deleted_at is not None
            or blocked_at(actor) is not None
        ):
            raise AccessDeniedError
        address = (actor_id, object_key, reference, self_profile)
        if address in state.decisions:
            return state.decisions[address]
        administrator = is_administrator(actor)
        if administrator and actor_id not in state.policies:
            state.policies[actor_id] = PolicyState(
                await self._repository.revision(), ()
            )
        policy = (
            state.policies[actor_id]
            if administrator
            else await self._repository.effective_policy(actor_id)
        )
        capability = {"User": "users", "Group": "roles", "Role": "roles"}.get(
            object_key
        )
        if self_profile and (object_key != "User" or not reference):
            raise AccessDeniedError
        granted_key: str | None = None
        if (
            reference
            and capability
            and (permits(policy, capability, "read") or self_profile)
        ):
            granted_key = object_key
            reference_key = (actor_id, object_key)
            if reference_key not in state.reference_policies:
                grant = Permission(object_key, "read", "all")
                state.reference_policies[reference_key] = replace(
                    policy,
                    permissions=(*policy.permissions, grant),
                    roles=(*policy.roles, (grant,)),
                )
            policy = state.reference_policies[reference_key]
        # Deny ungranted resources before registry lookup, avoiding existence
        # disclosure.
        if not administrator and not any(
            rule.object_key in {object_key, "*"}
            and rule.field_key is None
            and rule.action in {"read", "*"}
            and rule.scope in {"own", "group", "all"}
            for rule in policy.permissions
        ):
            raise AccessDeniedError
        definition = await self._repository.definition(object_key)
        if definition.archived:
            raise AccessDeniedError
        if definition.persistence != "physical" and not reference:
            # User/Group/Role keep protected IAM routes; no generic bypass for admins.
            raise AccessDeniedError
        access = await self._prepared_plan(
            state,
            actor_id,
            policy,
            administrator=administrator,
            granted_key=granted_key,
        )
        decision = RecordDecision(
            definition,
            policy,
            administrator,
            actor_id,
            access.groups,
            access.graph,
            state.model_revision,
            access,
        )
        state.decisions[address] = decision
        return decision

    async def _prepared_plan(
        self,
        state: AccessOperationState,
        actor_id: UUID,
        policy: PolicyState,
        *,
        administrator: bool,
        granted_key: str | None,
    ) -> EffectiveAccessPlan:
        plan_key = (actor_id, granted_key)
        cached = state.plans.get(plan_key)
        if cached is not None:
            return cached
        if state.definitions is None:
            state.definitions = await self._repository.definitions()
            state.graph = RelationGraph(state.definitions)
            proof = self._domain_key() if self._domain_key is not None else None
            state.model_revision = (
                proof[0] if proof is not None else source_digest(state.definitions)
            )
        groups = () if administrator else await self._repository.active_groups(actor_id)
        if self._await_ready is not None:
            key = self._ready_key(
                actor_id, policy, administrator, groups, state.definitions, granted_key
            )
            prepared = self._ready.get(key)
            if prepared is None:
                await self._await_ready()
                prepared = self._ready.get(key)
            if prepared is None:
                message = "Current access publication is not ready"
                raise AccessSchemaError(message)
            if state.graph is None:
                message = "Current access graph is not ready"
                raise AccessSchemaError(message)
            access = bind_prepared_access_plan(
                prepared,
                state.definitions,
                policy=policy,
                graph=state.graph,
                actor_id=actor_id,
                groups=groups,
            )
            state.plans[plan_key] = access
            return access
        canonical = merge_effective_acl(
            policy, state.definitions, administrator=administrator
        )
        access = compile_access_plan(
            canonical,
            state.definitions,
            graph=state.graph,
            actor_id=actor_id,
            groups=groups,
        )
        state.plans[plan_key] = access
        return access
