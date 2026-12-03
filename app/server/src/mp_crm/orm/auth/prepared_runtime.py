"""Independent source-owned preparation for SQL-free session/authorization reads."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, replace
from itertools import batched
from typing import TYPE_CHECKING

from sqlalchemy.ext.asyncio import async_sessionmaker

from mp_crm.core.access.errors import AccessSchemaError
from mp_crm.core.auth.prepared_sessions import PreparedSessions
from mp_crm.core.cache.refresh import PreparedRefreshLoop
from mp_crm.orm.access.repository import AccessRepository
from mp_crm.orm.auth.session_repository import SessionRepository
from mp_crm.orm.cache_proof import RuntimeCacheProof, current_cache_proof
from mp_crm.orm.calculations.locking import lock_calculations
from mp_crm.orm.execution.cache_revisions import read_revisions
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.registry import Registry

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Iterable, Mapping
    from uuid import UUID

    from sqlalchemy.ext.asyncio import AsyncEngine

    from mp_crm.calculations.catalogue import CalculationCatalogue
    from mp_crm.core.access.access_plan import PreparedAccessPlan
    from mp_crm.core.access.authorization import RecordAuthorization
    from mp_crm.core.auth.models import StoredSession
    from mp_crm.core.auth.policy import AuthenticationPolicy
    from mp_crm.core.cache.publication import PublicationStore
    from mp_crm.core.cache.session_auth_snapshot import PreparedSessionAuthentication
    from mp_crm.core.cache.shared import SharedCache
    from mp_crm.orm.access.policy_warming import PreparedPolicyInput
    from mp_crm.orm.execution.cache_revisions import CacheDomain
    from mp_crm.records.metadata_publication import MetadataPublication
    from mp_crm.records.models import AppliedPublicationStamp, ObjectDefinition


async def _complete_batch[T](operations: Iterable[Awaitable[T]]) -> tuple[T, ...]:
    results = await asyncio.gather(*operations, return_exceptions=True)
    completed: list[T] = []
    for result in results:
        if isinstance(result, BaseException):
            raise result
        completed.append(result)
    return tuple(completed)


@dataclass(frozen=True, slots=True)
class _Source:
    fingerprint: tuple[int, int]
    actors: list[PreparedPolicyInput]
    definitions: tuple[ObjectDefinition, ...]
    snapshots: list[tuple[bytes, PreparedSessionAuthentication]]


class PreparedAuthRuntime:
    def __init__(  # noqa: PLR0913 - composition of existing authoritative owners
        self,
        engine: AsyncEngine,
        cache: SharedCache,
        publications: PublicationStore,
        metadata: MetadataPublication,
        policy: AuthenticationPolicy,
        authorizer: RecordAuthorization,
        *,
        payload_ttl_seconds: float = 30,
    ) -> None:
        self._payload_ttl = payload_ttl_seconds
        self._payload_renew_interval = payload_ttl_seconds / 3
        self._engine, self._cache, self._metadata = engine, cache, metadata
        self._registry = Registry()
        self._uow = SqlAlchemyUnitOfWork(
            async_sessionmaker(engine, expire_on_commit=False)
        )
        self._proof = RuntimeCacheProof(self._registry)
        self._policies = AccessRepository(self._uow, self._registry)
        self._policies.configure_policy_inputs_cache(
            cache, ttl_seconds=payload_ttl_seconds, timeout_seconds=5
        )
        self._source_sessions = SessionRepository(self._uow, self._registry, policy)
        self._authorizer = authorizer
        self.sessions = PreparedSessions(
            cache, publications, payload_ttl_seconds=payload_ttl_seconds
        )
        self.sessions.configure_observer_lease()
        self._revision_reader: (
            Callable[[], Awaitable[Mapping[CacheDomain, int]]] | None
        ) = None
        self.sessions.configure_metadata(self._catalogue)
        self.sessions.configure_waiter(self._wait_existing)
        self._loop = PreparedRefreshLoop(self.refresh, interval_seconds=0.1)
        self._leases: dict[bytes, UUID] = {}
        self._fingerprint: tuple[int, int] | None = None
        self._payload_renewed = 0.0
        self._ready = asyncio.Event()
        self._actor_inputs: dict[UUID, PreparedPolicyInput] = {}
        self._session_sources: dict[bytes, PreparedSessionAuthentication] = {}
        self._change_epoch = 0
        self._observe_commit: Callable[[], Awaitable[None]] | None = None

    async def _catalogue(self, stamp: AppliedPublicationStamp) -> CalculationCatalogue:
        _, catalogue = await self._metadata.catalogue(stamp)
        return catalogue

    async def _lock(self) -> None:
        await lock_calculations(self._uow.session, shared=True)
        await self._proof.lock_administration(self._uow.session, shared=True)

    def configure_revision_reader(
        self,
        reader: Callable[[], Awaitable[Mapping[CacheDomain, int]]],
        *,
        observe_commit: Callable[[], Awaitable[None]] | None = None,
    ) -> None:
        self._revision_reader = reader
        self._observe_commit = observe_commit

    async def _source_fingerprint(self) -> tuple[int, int]:
        if self._revision_reader is None:
            message = "Authentication source observer is unavailable"
            raise AccessSchemaError(message)
        revisions = await self._revision_reader()
        return (revisions["metadata"], revisions["identity"])

    @staticmethod
    def _generation(fingerprint: tuple[int, int]) -> bytes:
        return f"{fingerprint[0]:020d}{fingerprint[1]:020d}".encode("ascii")

    async def _persist_touch(self, session: StoredSession) -> None:
        async def write() -> tuple[bytes, StoredSession] | None:
            await self._lock()
            return await self._source_sessions.persist_prepared_touch(session)

        persisted = await self._uow.execute(write)
        if persisted is not None:
            await self.sessions.publish_touch(*persisted)

    async def refresh(self) -> None:
        fingerprint = await self._source_fingerprint()
        stop = asyncio.Event()
        renew = asyncio.create_task(self._renew_observer(fingerprint, stop))
        try:
            await self._refresh()
        finally:
            stop.set()
            await renew

    async def _refresh(self) -> None:
        epoch = self._change_epoch
        await self.sessions.persist_touches(self._persist_touch)
        fingerprint = await self._source_fingerprint()
        if fingerprint == self._fingerprint:
            if (
                asyncio.get_running_loop().time() - self._payload_renewed
                >= self._payload_renew_interval
            ):
                await self.sessions.renew_payloads(self._leases)
                self._payload_renewed = asyncio.get_running_loop().time()
            await self._confirm_observer(fingerprint, epoch)
            return
        self._ready.clear()
        target: dict[tuple[object, ...], PreparedAccessPlan] = {}
        source = await self._prepare_source()
        prepared_fingerprint = source.fingerprint
        actors, definitions, snapshots = (
            source.actors,
            source.definitions,
            source.snapshots,
        )
        if (
            epoch != self._change_epoch
            or prepared_fingerprint != await self._source_fingerprint()
        ):
            return  # Independent next pass retries; old leases are not renewed.
        self.sessions.select_observer_generation(self._generation(prepared_fingerprint))
        unchanged = self._unchanged(actors, snapshots)
        stop = asyncio.Event()
        renew = asyncio.create_task(self._renew_observer(prepared_fingerprint, stop))
        try:
            await self._rebind_unchanged(unchanged)
            for batch in batched(actors, 8, strict=False):
                await _complete_batch(
                    self._warm_actor(target, item, definitions) for item in batch
                )
            if (
                epoch != self._change_epoch
                or prepared_fingerprint != await self._source_fingerprint()
            ):
                return
            leases = await self._publish_sessions(snapshots)
            await self.sessions.retain_payloads(snapshots, leases)
            if not await self._confirm_observer(prepared_fingerprint, epoch):
                return
        finally:
            stop.set()
            await renew
        # A committed change can invalidate readiness while a previous refresh
        # is awaiting cache I/O. Only its own serialized refresh may satisfy it.
        if epoch != self._change_epoch:
            return
        self._payload_renewed = asyncio.get_running_loop().time()
        self._authorizer.publish_prepared_access(target)
        self.sessions.retain_prepared_actors([snapshot for _, snapshot in snapshots])
        self._leases = leases
        self._actor_inputs = {item.actor_id: item for item in actors}
        self._session_sources = dict(snapshots)
        self._fingerprint = prepared_fingerprint
        self._ready.set()

    async def _warm_actor(
        self,
        target: dict[tuple[object, ...], PreparedAccessPlan],
        item: PreparedPolicyInput,
        definitions: tuple[ObjectDefinition, ...],
    ) -> None:
        entries = await asyncio.to_thread(
            self._authorizer.warm_prepared_actor,
            target,
            item.actor_id,
            item.policy,
            administrator=item.administrator,
            groups=item.groups,
            definitions=definitions,
        )
        # A batch contains at most eight owners and each owner writes one entry
        # at a time, bounding Redis concurrency as well as compiler workers.
        for key, payload in entries:
            if not await self._cache.put(key, payload, ttl_seconds=self._payload_ttl):
                message = "Prepared access payload publication failed"
                raise AccessSchemaError(message)

    async def _publish_sessions(
        self, snapshots: list[tuple[bytes, PreparedSessionAuthentication]]
    ) -> dict[bytes, UUID]:
        leases: dict[bytes, UUID] = {}
        for batch in batched(snapshots, 2, strict=False):
            revisions = await _complete_batch(
                self.sessions.publish(digest, snapshot) for digest, snapshot in batch
            )
            for (digest, _), revision in zip(batch, revisions, strict=True):
                if revision is None:
                    message = "Prepared session publication failed"
                    raise AccessSchemaError(message)
                leases[digest] = revision
        for digest in self._leases.keys() - leases.keys():
            await self.sessions.revoke(digest)
        return leases

    async def _prepare_source(self) -> _Source:
        actors: list[PreparedPolicyInput] = []
        definitions: tuple[ObjectDefinition, ...] = ()
        snapshots: list[tuple[bytes, PreparedSessionAuthentication]] = []

        async def prepare() -> tuple[int, int]:
            nonlocal definitions
            await self._lock()
            proof = current_cache_proof(self._uow.session)
            if proof is None:
                message = "Prepared auth source proof is unavailable"
                raise AccessSchemaError(message)
            definitions = await self._policies.definitions()

            def consume(inputs: tuple[PreparedPolicyInput, ...]) -> None:
                actors.extend(inputs)

            cursor = None
            while True:
                cursor = await self._policies.warm_policy_inputs_page(
                    cursor, consume=consume
                )
                if cursor is None:
                    break
            cursor = None
            while True:
                cursor, page = await self._source_sessions.prepared_authentication_page(
                    cursor
                )
                snapshots.extend(page)
                if cursor is None:
                    break
            revisions = await read_revisions(self._uow.session)
            return (revisions["metadata"], revisions["identity"])

        fingerprint = await self._uow.execute(prepare)
        return _Source(fingerprint, actors, definitions, snapshots)

    def _unchanged(
        self,
        actors: list[PreparedPolicyInput],
        snapshots: list[tuple[bytes, PreparedSessionAuthentication]],
    ) -> dict[bytes, UUID]:
        unchanged: set[UUID] = set()
        for item in actors:
            old = self._actor_inputs.get(item.actor_id)
            if old is not None and replace(
                old,
                policy=replace(old.policy, revision=0),
                groups=tuple(sorted(old.groups)),
            ) == replace(
                item,
                policy=replace(item.policy, revision=0),
                groups=tuple(sorted(item.groups)),
            ):
                unchanged.add(item.actor_id)
        leases: dict[bytes, UUID] = {}
        for digest, snapshot in snapshots:
            previous = self._session_sources.get(digest)
            if (
                snapshot.user.id in unchanged
                and previous is not None
                and replace(previous, policy_revision=snapshot.policy_revision)
                == snapshot
                and digest in self._leases
            ):
                leases[digest] = self._leases[digest]
        return leases

    async def _rebind_unchanged(self, leases: dict[bytes, UUID]) -> None:
        # Rebind unchanged pointers to the new proof once. Their immutable
        # authorization payload is valid because exact inputs were compared.
        for batch in batched(leases.items(), 8, strict=False):
            if not all(
                await asyncio.gather(
                    *(
                        self.sessions.rebind(digest, revision)
                        for digest, revision in batch
                    )
                )
            ):
                return

    async def _confirm_observer(self, fingerprint: tuple[int, int], epoch: int) -> bool:
        current = await self._source_fingerprint()
        if current != fingerprint:
            # Fence remote changes even before their replacement payload exists.
            await self.sessions.renew_observer(self._generation(current))
            return False
        if epoch != self._change_epoch:
            return False
        if not await self.sessions.renew_observer(self._generation(fingerprint)):
            message = "Authentication observer publication failed"
            raise AccessSchemaError(message)
        return True

    async def _renew_observer(
        self,
        fingerprint: tuple[int, int],
        stop: asyncio.Event,
    ) -> None:
        while not stop.is_set():
            current = await self._source_fingerprint()
            if current != fingerprint:
                await self.sessions.renew_observer(self._generation(current))
                return
            await self.sessions.renew_observer(self._generation(fingerprint))
            try:
                await asyncio.wait_for(stop.wait(), timeout=0.1)
            except TimeoutError:
                continue

    async def _wait_existing(self) -> None:
        await self._ready.wait()

    async def start(self) -> None:
        await self._proof.prepare(self._engine)
        await self._loop.start()

    async def changed(self) -> None:
        self._change_epoch += 1
        self._fingerprint = None
        self._ready.clear()
        async with asyncio.timeout(10):
            if self._observe_commit is not None:
                await self._observe_commit()
            while not self._ready.is_set():
                await self._loop.request_refresh()
                if not self._ready.is_set():
                    await asyncio.sleep(0.025)

    async def close(self) -> None:
        await self._loop.close()
        await self._registry.close()
