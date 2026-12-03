"""Prepared session reads and explicit change/background publication lifecycle."""

from __future__ import annotations

import asyncio
import hashlib
import math
from dataclasses import replace
from datetime import UTC, datetime
from itertools import batched
from typing import TYPE_CHECKING
from uuid import UUID, uuid5

from mp_crm.core.access.access_plan import (
    PreparedAccessPlan,
    bind_prepared_access_plan,
    prepare_access_plan,
)
from mp_crm.core.access.errors import AccessSchemaError
from mp_crm.core.access.models import Permission, PolicyState
from mp_crm.core.access.operation_state import AccessOperationState
from mp_crm.core.cache.access_plan_snapshot import (
    AccessPlanCacheContext,
    access_plan_snapshot_key,
    decode_access_plan_snapshot,
    restore_prepared_access_plan,
)
from mp_crm.core.cache.applied_domain import AppliedDomain
from mp_crm.core.cache.policy_inputs_snapshot import (
    PolicyInputsCacheContext,
    decode_policy_inputs,
    policy_inputs_key,
)
from mp_crm.core.identity.user_state import (
    blocked_at,
    credential_version,
    is_administrator,
)

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Sequence

    from mp_crm.calculations.catalogue import CalculationCatalogue
    from mp_crm.core.auth.models import StoredSession
    from mp_crm.core.cache.policy_inputs_snapshot import PermissionWireSnapshot
    from mp_crm.core.cache.publication import PublicationStore
    from mp_crm.core.cache.shared import SharedCache
    from mp_crm.records.models import AppliedPublicationStamp
from mp_crm.core.auth.errors import AuthenticationRequiredError
from mp_crm.core.cache.key import CacheKey
from mp_crm.core.cache.session_auth_snapshot import (
    PreparedSessionAuthentication,
    SessionActivity,
    SessionSnapshotContext,
    decode_session_activity,
    decode_session_snapshot,
    encode_session_snapshot,
    session_snapshot_key,
)
from mp_crm.records.prepared_codec import prepared_key

_POINTER_TTL_MS = 1000
_MAX_PENDING_TOUCHES = 8192


def session_pointer(digest: bytes) -> CacheKey:
    return CacheKey("session-ready", digest.hex(), "active-v2")


def session_activity_key(digest: bytes) -> CacheKey:
    return CacheKey("session-activity", digest.hex(), "v1")


class PreparedSessions:
    def __init__(
        self,
        cache: SharedCache,
        publications: PublicationStore,
        *,
        payload_ttl_seconds: float = 30,
    ) -> None:
        if not math.isfinite(payload_ttl_seconds) or payload_ttl_seconds <= 1:
            message = "Session payload lifetime must exceed observer lifetime"
            raise ValueError(message)
        self._retained_payloads: dict[CacheKey, bytes] = {}
        self._observer_generation: bytes | None = None
        self._cache = cache
        self._publications = publications
        self._payload_ttl = payload_ttl_seconds
        self._touches: dict[UUID, StoredSession] = {}
        self._actor_templates: dict[
            tuple[object, ...],
            tuple[PolicyState, tuple[UUID, ...], dict[str | None, PreparedAccessPlan]],
        ] = {}
        self._wait_ready: Callable[[], Awaitable[None]] | None = None
        self._catalogue: (
            Callable[[AppliedPublicationStamp], Awaitable[CalculationCatalogue]] | None
        ) = None

    def configure_metadata(
        self, load: Callable[[AppliedPublicationStamp], Awaitable[CalculationCatalogue]]
    ) -> None:
        self._catalogue = load

    def configure_waiter(self, wait_ready: Callable[[], Awaitable[None]]) -> None:
        self._wait_ready = wait_ready

    async def prepare_actor(
        self, value: PreparedSessionAuthentication
    ) -> AccessOperationState:
        try:
            return await self._prepare_actor(value)
        except AccessSchemaError:
            if self._wait_ready is None:
                raise
            try:
                async with asyncio.timeout(1):
                    await self._wait_ready()
            except TimeoutError as error:
                message = "Current access publication is not ready"
                raise AccessSchemaError(message) from error
            return await self._prepare_actor(value)

    async def _prepare_actor(
        self, value: PreparedSessionAuthentication, *, install: bool = False
    ) -> AccessOperationState:
        stamp = value.metadata_stamp
        revision, schema = value.policy_revision, value.access_schema_revision
        if (
            stamp is None
            or revision is None
            or schema is None
            or self._catalogue is None
        ):
            message = "Prepared authentication authority is unavailable"
            raise AccessSchemaError(message)
        catalogue = await self._catalogue(stamp)
        administrator = is_administrator(value.user)
        actor = value.user.id
        template_key = (actor, stamp, revision, schema, administrator)
        cached = self._actor_templates.get(template_key)
        if cached is not None:
            return self._bind_templates(value, catalogue, cached)
        policy, groups = await self._policy_inputs(
            actor, revision, schema, administrator=administrator
        )
        state = AccessOperationState()
        state.accounts[actor] = value.user
        state.policy_revision = revision
        state.policies[actor] = policy
        state.groups[actor] = groups
        state.definitions = catalogue.definitions
        state.graph = catalogue.active_relations
        state.model_revision = stamp.source_revision
        domain = AppliedDomain(
            stamp.source_revision, stamp.identity_revision, catalogue.definitions
        )
        contexts: list[tuple[str | None, AccessPlanCacheContext]] = []
        for grant_key in (None, "User", "Group", "Role"):
            effective = policy
            if grant_key is not None:
                grant = Permission(grant_key, "read", "all")
                effective = replace(
                    policy,
                    permissions=(*policy.permissions, grant),
                    roles=(*policy.roles, (grant,)),
                )
                state.reference_policies[(actor, grant_key)] = effective
            contexts.append(
                (
                    grant_key,
                    AccessPlanCacheContext(
                        actor,
                        effective,
                        domain,
                        administrator,
                        groups,
                        "ordinary" if grant_key is None else "reference",
                        grant_key,
                        catalogue.active_relations,
                    ),
                )
            )
        payloads = await asyncio.gather(
            *(
                self._cache.get(access_plan_snapshot_key(context))
                for _, context in contexts
            )
        )
        for (grant_key, context), payload in zip(contexts, payloads, strict=True):
            plan = decode_access_plan_snapshot(payload, context)
            if plan is None:
                message = "Prepared actor plan is unavailable"
                raise AccessSchemaError(message)
            state.plans[(actor, grant_key)] = bind_prepared_access_plan(
                restore_prepared_access_plan(plan, context),
                catalogue.definitions,
                policy=context.policy,
                graph=catalogue.active_relations,
                actor_id=actor,
                groups=groups,
            )
        if install:
            templates = {
                grant: prepare_access_plan(plan)
                for (_, grant), plan in state.plans.items()
            }
            self._actor_templates[template_key] = (policy, groups, templates)
        return state

    async def _policy_inputs(
        self, actor: UUID, revision: int, schema: int, *, administrator: bool
    ) -> tuple[PolicyState, tuple[UUID, ...]]:
        groups: tuple[UUID, ...] = ()
        policy = PolicyState(revision, ())
        if not administrator:
            context = PolicyInputsCacheContext(actor, revision, schema)
            wire = decode_policy_inputs(
                await self._cache.get(policy_inputs_key(context)), context
            )
            if wire is None:
                message = "Prepared actor policy is unavailable"
                raise AccessSchemaError(message)

            def rule(item: PermissionWireSnapshot) -> Permission:
                return Permission(
                    item.object_key, item.action, item.scope, item.field_key
                )

            policy = PolicyState(
                revision,
                tuple(rule(item) for item in wire.permissions),
                tuple(tuple(rule(item) for item in role) for role in wire.roles),
            )
            groups = wire.active_groups
        return policy, groups

    @staticmethod
    def _bind_templates(
        value: PreparedSessionAuthentication,
        catalogue: CalculationCatalogue,
        cached: tuple[
            PolicyState, tuple[UUID, ...], dict[str | None, PreparedAccessPlan]
        ],
    ) -> AccessOperationState:
        policy, groups, templates = cached
        actor = value.user.id
        state = AccessOperationState()
        state.accounts[actor] = value.user
        state.policy_revision = policy.revision
        state.policies[actor] = policy
        state.groups[actor] = groups
        state.definitions = catalogue.definitions
        state.graph = catalogue.active_relations
        state.model_revision = (
            value.metadata_stamp.source_revision
            if value.metadata_stamp is not None
            else ""
        )
        for grant, template in templates.items():
            effective = template.acl.source_policy
            if grant is not None:
                state.reference_policies[(actor, grant)] = effective
            state.plans[(actor, grant)] = bind_prepared_access_plan(
                template,
                catalogue.definitions,
                policy=effective,
                graph=catalogue.active_relations,
                actor_id=actor,
                groups=groups,
            )
        return state

    def retain_prepared_actors(
        self, values: list[PreparedSessionAuthentication]
    ) -> None:
        keys = {
            (
                value.user.id,
                value.metadata_stamp,
                value.policy_revision,
                value.access_schema_revision,
                is_administrator(value.user),
            )
            for value in values
        }
        self._actor_templates = {
            key: value for key, value in self._actor_templates.items() if key in keys
        }

    def configure_observer_lease(self) -> None:
        self._observer_generation = b"pending"

    async def renew_observer(self, generation: bytes) -> bool:
        pointer = CacheKey("session-ready", "observer", "active-v2")
        return await self._publications.publish_fenced(
            pointer,
            generation,
            (),
            ttl_ms=500,
            fence=CacheKey("session-ready", "source-fence", "v1"),
            generation=generation,
        )

    def select_observer_generation(self, generation: bytes) -> None:
        self._observer_generation = generation

    async def read(
        self, digest: bytes, *, now: datetime
    ) -> PreparedSessionAuthentication:
        deadline = asyncio.get_running_loop().time() + 1.0
        while True:
            try:
                return await self._read_once(digest, now=now)
            except AccessSchemaError:
                if asyncio.get_running_loop().time() >= deadline:
                    raise
                # Only wait for the independent producer; readers never start it.
                await asyncio.sleep(0.025)

    async def _read_once(
        self, digest: bytes, *, now: datetime
    ) -> PreparedSessionAuthentication:
        pointer = await self._publications.read(session_pointer(digest))
        if self._observer_generation is not None:
            lease = await self._publications.read(
                CacheKey("session-ready", "observer", "active-v2")
            )
            prefix, separator, raw_pointer = (pointer or b"").partition(b":")
            if lease is None or not separator or prefix != lease:
                message = "Current authentication observer is unavailable"
                raise AccessSchemaError(message)
            pointer = raw_pointer
        if pointer == b"revoked":
            raise AuthenticationRequiredError
        try:
            revision = UUID(pointer.decode("ascii")) if pointer is not None else None
        except (ValueError, UnicodeError):
            revision = None
        if revision is None:
            message = "Current session publication is unavailable"
            raise AccessSchemaError(message)
        context = SessionSnapshotContext(revision, digest)
        payload, activity_payload = await asyncio.gather(
            self._cache.get(session_snapshot_key(context)),
            self._publications.read(session_activity_key(digest)),
        )
        if payload is None:
            message = "Current session payload is unavailable"
            raise AccessSchemaError(message)
        activity = decode_session_activity(activity_payload)
        if activity_payload is not None and activity is None:
            message = "Session activity publication is invalid"
            raise AccessSchemaError(message)
        value = decode_session_snapshot(payload, context, now=now, activity=activity)
        if value is None:
            raise AuthenticationRequiredError
        return value

    async def publication_dependencies(
        self, value: PreparedSessionAuthentication
    ) -> tuple[CacheKey, ...]:
        stamp = value.metadata_stamp
        if stamp is None:
            message = "Session publication requires prepared metadata"
            raise AccessSchemaError(message)
        metadata = prepared_key(stamp)
        if (
            value.session.revoked_at is not None
            or value.user.deleted_at is not None
            or blocked_at(value.user) is not None
            or credential_version(value.user) != value.session.credential_version
        ):
            return (metadata,)
        state = await self._prepare_actor(value, install=True)
        actor = value.user.id
        policy = state.policies[actor]
        definitions = state.definitions
        if definitions is None or value.access_schema_revision is None:
            message = "Prepared actor domain is unavailable"
            raise AccessSchemaError(message)
        domain = AppliedDomain(
            stamp.source_revision, stamp.identity_revision, definitions
        )
        administrator = is_administrator(value.user)
        keys = [metadata]
        if not administrator:
            keys.append(
                policy_inputs_key(
                    PolicyInputsCacheContext(
                        actor, policy.revision, value.access_schema_revision
                    )
                )
            )
        for grant_key in (None, "User", "Group", "Role"):
            effective = (
                policy
                if grant_key is None
                else state.reference_policies[(actor, grant_key)]
            )
            context = AccessPlanCacheContext(
                actor,
                effective,
                domain,
                administrator,
                state.groups[actor],
                "ordinary" if grant_key is None else "reference",
                grant_key,
                state.graph,
            )
            keys.append(access_plan_snapshot_key(context))
        return tuple(keys)

    async def publish(
        self, digest: bytes, value: PreparedSessionAuthentication
    ) -> UUID | None:
        dependencies = await self.publication_dependencies(value)
        pointer = session_pointer(digest)
        expected = await self._publications.read(pointer)
        neutral = encode_session_snapshot(
            value, SessionSnapshotContext(UUID(int=0), digest)
        )
        revision = uuid5(UUID(int=0), hashlib.sha256(neutral).hexdigest())
        context = SessionSnapshotContext(revision, digest)
        key = session_snapshot_key(context)
        payload = encode_session_snapshot(value, context)
        if not await self._cache.put(key, payload, ttl_seconds=self._payload_ttl):
            return None
        if not await self._publish(
            pointer,
            expected,
            self._pointer_value(revision),
            (key, *dependencies),
            ttl_ms=self._pointer_ttl(),
        ):
            return None
        return revision

    async def _publish(
        self,
        pointer: CacheKey,
        expected: bytes | None,
        value: bytes,
        dependencies: Sequence[CacheKey],
        *,
        ttl_ms: int,
    ) -> bool:
        if self._observer_generation is None:
            return await self._publications.publish(
                pointer, expected, value, dependencies, ttl_ms=ttl_ms
            )
        return await self._publications.publish_fenced(
            pointer,
            value,
            dependencies,
            ttl_ms=ttl_ms,
            fence=CacheKey("session-ready", "source-fence", "v1"),
            generation=self._observer_generation,
        )

    def _pointer_value(self, revision: UUID) -> bytes:
        value = str(revision).encode()
        return (
            value
            if self._observer_generation is None
            else self._observer_generation + b":" + value
        )

    def _pointer_ttl(self) -> int:
        return (
            _POINTER_TTL_MS
            if self._observer_generation is None
            else int(self._payload_ttl * 500)
        )

    async def retain_payloads(
        self,
        snapshots: list[tuple[bytes, PreparedSessionAuthentication]],
        revisions: dict[bytes, UUID],
    ) -> None:
        keys: set[CacheKey] = set()
        for digest, value in snapshots:
            keys.add(
                session_snapshot_key(SessionSnapshotContext(revisions[digest], digest))
            )
            dependencies = await self.publication_dependencies(value)
            keys.update(dependencies[1:])  # Metadata lifecycle belongs to its owner.
        retained: dict[CacheKey, bytes] = {}
        for batch in batched(keys, 8, strict=False):
            payloads = await asyncio.gather(*(self._cache.get(key) for key in batch))
            for key, payload in zip(batch, payloads, strict=True):
                if payload is None:
                    message = "Prepared authentication dependency disappeared"
                    raise AccessSchemaError(message)
                retained[key] = payload
        self._retained_payloads = retained

    async def renew_payloads(self, revisions: dict[bytes, UUID]) -> None:
        for batch in batched(self._retained_payloads.items(), 8, strict=False):
            if not all(
                await asyncio.gather(
                    *(
                        self._cache.put(key, payload, ttl_seconds=self._payload_ttl)
                        for key, payload in batch
                    )
                )
            ):
                message = "Prepared authentication payload renewal failed"
                raise AccessSchemaError(message)
        for batch in batched(revisions.items(), 8, strict=False):
            if not all(
                await asyncio.gather(
                    *(self.rebind(digest, revision) for digest, revision in batch)
                )
            ):
                message = "Prepared authentication pointer renewal failed"
                raise AccessSchemaError(message)

    async def rebind(self, digest: bytes, revision: UUID) -> bool:
        pointer = session_pointer(digest)
        expected = await self._publications.read(pointer)
        key = session_snapshot_key(SessionSnapshotContext(revision, digest))
        return await self._publish(
            pointer,
            expected,
            self._pointer_value(revision),
            (key,),
            ttl_ms=self._pointer_ttl(),
        )

    async def keepalive(self, digest: bytes, revision: UUID) -> bool:
        """Only a healthy independent source observer may renew pointer freshness."""
        value = str(revision).encode()
        key = session_snapshot_key(SessionSnapshotContext(revision, digest))
        return await self._publications.publish(
            session_pointer(digest), value, value, (key,), ttl_ms=_POINTER_TTL_MS
        )

    async def revoke(self, digest: bytes) -> bool:
        pointer = session_pointer(digest)
        expected = await self._publications.read(pointer)
        return await self._publish(
            pointer,
            expected,
            b"revoked"
            if self._observer_generation is None
            else self._observer_generation + b":revoked",
            (),
            ttl_ms=self._pointer_ttl(),
        )

    def queue_touch(self, session: StoredSession) -> None:
        previous = self._touches.get(session.id)
        if previous is None and len(self._touches) >= _MAX_PENDING_TOUCHES:
            message = "Session heartbeat persistence is unavailable"
            raise AccessSchemaError(message)
        if previous is None or previous.last_seen_at < session.last_seen_at:
            self._touches[session.id] = session

    async def publish_touch(self, digest: bytes, session: StoredSession) -> None:
        """CAS only this token's monotonic liveness after its SQL update commits."""
        pointer = session_activity_key(digest)
        activity = SessionActivity.from_session(session)
        for _ in range(3):
            expected = await self._publications.read(pointer)
            previous = decode_session_activity(expected)
            if previous is not None:
                if previous.session_id != session.id:
                    message = "Session activity identity mismatch"
                    raise AccessSchemaError(message)
                if (
                    previous.last_seen_at >= activity.last_seen_at
                    and previous.idle_expires_at >= activity.idle_expires_at
                ):
                    return
                activity = SessionActivity.from_session(previous.apply(session))
            ttl_ms = int(
                (session.absolute_expires_at - datetime.now(UTC)).total_seconds() * 1000
            )
            if ttl_ms <= 0:
                return
            if await self._publications.publish(
                pointer,
                expected,
                activity.model_dump_json().encode(),
                (),
                ttl_ms=ttl_ms,
            ):
                return
        message = "Session activity publication is unavailable"
        raise AccessSchemaError(message)

    async def persist_touches(
        self,
        persist: Callable[[StoredSession], Awaitable[None]],
        *,
        limit: int = 128,
    ) -> int:
        """Drain heartbeats; failures retain the queued update for retry."""
        completed = 0
        for identity, session in tuple(self._touches.items())[:limit]:
            await persist(session)
            if self._touches.get(identity) is session:
                self._touches.pop(identity)
            completed += 1
        return completed
