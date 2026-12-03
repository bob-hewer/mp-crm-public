"""Per-user publication of normalized preferences; readers never consult SQL."""

from __future__ import annotations

import asyncio
import hashlib
import json
import time
from dataclasses import dataclass
from typing import TYPE_CHECKING, cast

from sqlalchemy import Integer, func, select
from sqlalchemy.dialects.postgresql import array

from mp_crm.core.cache.key import CacheKey
from mp_crm.core.cache.refresh import PreparedRefreshLoop
from mp_crm.core.configuration.errors import ConfigurationUnavailableError
from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.orm.calculations.locking import CALCULATION_LOCK
from mp_crm.orm.configuration.preference_defaults import preference_baseline
from mp_crm.orm.execution.cache_revisions import read_revisions
from mp_crm.orm.presentation.preference_repository import (
    PREFERENCE_LOCK,
    preference_lock_key,
)
from mp_crm.orm.presentation.tables import preferences
from mp_crm.presentation.preference_scopes import effective_preferences
from mp_crm.presentation.preferences import (
    DEFAULTS,
    OPTIONAL_PREFERENCE_KEYS,
    PreferenceState,
    prepare_preferences,
)
from mp_crm.records.models import AppliedPublicationStamp
from mp_crm.records.storage import identity_table, record_table

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Mapping
    from uuid import UUID

    from sqlalchemy import Table
    from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

    from mp_crm.core.cache.publication import PublicationStore
    from mp_crm.core.cache.shared import SharedCache
    from mp_crm.orm.execution.cache_revisions import CacheDomain
    from mp_crm.records.registry import Registry

_PAGE_SIZE = 128
_REDIS_BATCH = 8
_POINTER_TTL_MS = 300_000
_READY_TTL_MS = 500
PREFERENCES_READY = CacheKey("preference-publication", "observer", "ready-v1")
_MANIFEST = CacheKey("preference-publication", "observer", "complete-v1")
_PAYLOAD_TTL = 600
_WAIT_SECONDS = 1
_RETRY_SECONDS = 0.025


def preference_pointer(user_id: UUID) -> CacheKey:
    return CacheKey("preference-publication", str(user_id), "ready-v1")


def preference_payload_key(
    user_id: UUID,
    version: int,
    stamp: AppliedPublicationStamp,
) -> CacheKey:
    revision = (
        f"v1:{version}:{stamp.generation}:"
        f"{stamp.source_revision}:{stamp.identity_revision}"
    )
    return CacheKey("preference-prepared", str(user_id), revision)


@dataclass(slots=True)
class _Entry:
    version: int
    stamp: AppliedPublicationStamp
    payload: bytes | None
    pointer: bytes
    renew_after: float = 0


def _entry(
    user_id: UUID, state: PreferenceState, stamp: AppliedPublicationStamp
) -> _Entry:
    prepared = prepare_preferences(state)
    payload = json.dumps(
        {"values": prepared.values, "recovered": prepared.recovered},
        sort_keys=True,
        ensure_ascii=False,
        separators=(",", ":"),
        allow_nan=False,
    ).encode()
    pointer = json.dumps(
        [
            1,
            str(user_id),
            state.version,
            stamp.generation,
            stamp.source_revision,
            stamp.identity_revision,
            hashlib.sha256(payload).hexdigest(),
        ],
        separators=(",", ":"),
    ).encode()
    return _Entry(state.version, stamp, payload, pointer)


def _pointer(
    user_id: UUID,
    payload: bytes | None,
) -> tuple[int, AppliedPublicationStamp, str] | None:
    if payload is None:
        return None
    try:
        raw = cast("object", json.loads(payload))
        if not isinstance(raw, list):
            return None
        parts = cast("list[object]", raw)
        part_count = 7
        if (
            len(parts) != part_count
            or type(parts[0]) is not int
            or parts[0] != 1
            or parts[1] != str(user_id)
        ):
            return None
        version, digest = parts[2], parts[6]
        if type(version) is not int or version < 0 or not isinstance(digest, str):
            return None
        stamp = AppliedPublicationStamp(
            cast("int", parts[3]),
            cast("str", parts[4]),
            cast("str", parts[5]),
        )
    except (ValueError, TypeError, RecursionError):
        return None
    else:
        return version, stamp, digest


def _restore(
    version: int, digest: str, payload: bytes | None
) -> PreferenceState | None:
    if payload is None or hashlib.sha256(payload).hexdigest() != digest:
        return None
    try:
        raw = cast("object", json.loads(payload))
        if not is_string_object(raw) or set(raw) != {"values", "recovered"}:
            return None
        values, recovered = raw["values"], raw["recovered"]
        if not is_string_object(values) or set(
            values
        ) - OPTIONAL_PREFERENCE_KEYS != set(DEFAULTS):
            return None
        if not isinstance(recovered, list) or not all(
            isinstance(item, str) for item in cast("list[object]", recovered)
        ):
            return None
        return PreferenceState(
            version,
            values,
            tuple(cast("list[str]", recovered)),
            prepared=True,
        )
    except (ValueError, TypeError, RecursionError):
        return None


def _ready_matches(payload: bytes, stamp: AppliedPublicationStamp) -> bool:
    try:
        raw: object = json.loads(payload)
        return isinstance(raw, list) and raw == [
            1,
            raw[1],
            raw[2],
            stamp.generation,
            stamp.source_revision,
            stamp.identity_revision,
        ]
    except (ValueError, TypeError, IndexError, RecursionError):
        return False


class PreparedPreferences:
    def __init__(
        self,
        registry: Registry,
        engine: AsyncEngine,
        cache: SharedCache,
        publications: PublicationStore,
    ) -> None:
        self._registry, self._engine = registry, engine
        self._cache, self._publications = cache, publications
        self._entries: dict[UUID, _Entry] = {}
        self._revision_reader: (
            Callable[[], Awaitable[Mapping[CacheDomain, int]]] | None
        ) = None
        self._revisions: tuple[int, int] | None = None
        self._ready_pointer: bytes | None = None
        self._renew_after = 0.0
        self._user_table: tuple[AppliedPublicationStamp, Table, UUID] | None = None
        self._lock = asyncio.Lock()
        self._loop = PreparedRefreshLoop(self._refresh)

    @property
    def retained_payload_bytes(self) -> int:
        return sum(len(entry.payload or b"") for entry in self._entries.values())

    def configure_revision_reader(
        self, reader: Callable[[], Awaitable[Mapping[CacheDomain, int]]]
    ) -> None:
        self._revision_reader = reader

    async def start(self) -> None:
        await self._loop.start()

    async def refresh(self) -> None:
        await self._loop.request_refresh()

    async def changed(self, user_id: UUID) -> None:
        """Post-commit one-user publication; do not scan or copy other users."""
        async with self._lock:
            actors = await self._page(None, user_id)
            if not actors:
                self._entries.pop(user_id, None)
                if not await self._cache.invalidate(preference_pointer(user_id)):
                    raise ConfigurationUnavailableError

    async def close(self) -> None:
        await self._loop.close()
        self._entries.clear()
        self._user_table = None

    async def get(self, user_id: UUID) -> PreferenceState:
        try:
            async with asyncio.timeout(_WAIT_SECONDS):
                while True:
                    proof = _pointer(
                        user_id,
                        await self._publications.read(preference_pointer(user_id)),
                    )
                    ready = await self._publications.read(PREFERENCES_READY)
                    if proof is not None and ready is not None:
                        version, stamp, digest = proof
                        if not _ready_matches(ready, stamp):
                            await asyncio.sleep(_RETRY_SECONDS)
                            continue
                        payload = await self._cache.get(
                            preference_payload_key(user_id, version, stamp)
                        )
                        result = _restore(version, digest, payload)
                        if result is not None:
                            return result
                    await asyncio.sleep(_RETRY_SECONDS)
        except TimeoutError as error:
            raise ConfigurationUnavailableError from error

    async def _observed(self) -> tuple[int, int]:
        if self._revision_reader is not None:
            values = await self._revision_reader()
        else:
            async with self._engine.connect() as connection:
                values = await read_revisions(connection)
        return values["preferences"], values["metadata"]

    async def _refresh(self) -> None:
        async with self._lock:
            observed = await self._observed()
            if observed == self._revisions and self._ready_pointer is not None:
                if time.monotonic() >= self._renew_after:
                    await self._renew_entries()
                if await self._publications.publish(
                    PREFERENCES_READY,
                    self._ready_pointer,
                    self._ready_pointer,
                    (_MANIFEST,),
                    ttl_ms=_READY_TTL_MS,
                ):
                    return
            await self._catch_up()

    async def _catch_up(self) -> None:
        # A missing global lease always needs independent producer proof. Reads
        # never call this path, including when Redis evicts an individual value.
        async with self._engine.connect() as connection:
            before = await read_revisions(connection)
        seen: set[UUID] = set()
        after = None
        while actors := await self._page(after, None):
            seen.update(actors)
            after = actors[-1]
        for actor in self._entries.keys() - seen:
            if not await self._cache.invalidate(preference_pointer(actor)):
                raise ConfigurationUnavailableError
            del self._entries[actor]
        async with self._engine.begin() as connection:
            await connection.execute(
                select(func.pg_advisory_xact_lock_shared(CALCULATION_LOCK))
            )
            after_revisions = await read_revisions(connection)
            revisions = (after_revisions["preferences"], after_revisions["metadata"])
            if revisions != (before["preferences"], before["metadata"]):
                raise ConfigurationUnavailableError
            stamp, _, _ = await self._table(connection)
            candidate = json.dumps(
                [
                    1,
                    *revisions,
                    stamp.generation,
                    stamp.source_revision,
                    stamp.identity_revision,
                ],
                separators=(",", ":"),
            ).encode()
            if not await self._cache.put(
                _MANIFEST, candidate, ttl_seconds=_PAYLOAD_TTL
            ):
                raise ConfigurationUnavailableError
            expected = await self._publications.read(PREFERENCES_READY)
            if not await self._publications.publish(
                PREFERENCES_READY,
                expected,
                candidate,
                (_MANIFEST,),
                ttl_ms=_READY_TTL_MS,
            ):
                raise ConfigurationUnavailableError
            self._revisions = revisions
            self._ready_pointer = candidate
            self._renew_after = time.monotonic() + _POINTER_TTL_MS / 4000

    async def _renew_entries(self) -> None:
        # Retain only compact proofs in the process. Prepared bytes stay in Redis;
        # TTL maintenance never validates/normalizes all users again.
        actors = list(self._entries)
        for offset in range(0, len(actors), _REDIS_BATCH):
            await asyncio.gather(
                *(
                    self._renew_entry(actor)
                    for actor in actors[offset : offset + _REDIS_BATCH]
                )
            )
            # A large unchanged population must not outlive the shared lease
            # while its long-lived payloads are renewed in bounded batches.
            if (
                await self._observed() != self._revisions
                or self._ready_pointer is None
                or not await self._publications.publish(
                    PREFERENCES_READY,
                    self._ready_pointer,
                    self._ready_pointer,
                    (_MANIFEST,),
                    ttl_ms=_READY_TTL_MS,
                )
            ):
                raise ConfigurationUnavailableError
        if self._ready_pointer is None or not await self._cache.put(
            _MANIFEST, self._ready_pointer, ttl_seconds=_PAYLOAD_TTL
        ):
            raise ConfigurationUnavailableError
        self._renew_after = time.monotonic() + _POINTER_TTL_MS / 4000

    async def _renew_entry(self, actor: UUID) -> None:
        entry = self._entries[actor]
        key = preference_payload_key(actor, entry.version, entry.stamp)
        payload = await self._cache.get(key)
        if payload is None:
            del self._entries[actor]
            self._revisions = None
            raise ConfigurationUnavailableError
        if not await self._cache.put(key, payload, ttl_seconds=_PAYLOAD_TTL):
            raise ConfigurationUnavailableError
        # A different process may have published a newer private preference.
        # Never overwrite that pointer from this producer's older compact index.
        if not await self._publications.publish(
            preference_pointer(actor),
            entry.pointer,
            entry.pointer,
            (key,),
            ttl_ms=_POINTER_TTL_MS,
        ):
            self._revisions = None
            raise ConfigurationUnavailableError

    async def _table(
        self, connection: AsyncConnection
    ) -> tuple[AppliedPublicationStamp, Table, UUID]:
        stamp = await self._registry.publication_stamp(connection, strict=True)
        if stamp is None:
            raise ConfigurationUnavailableError
        current = self._user_table
        if current is None or current[0] != stamp:
            catalogue = await self._registry.copy_prepared(stamp)
            if catalogue is None:
                raise ConfigurationUnavailableError
            definition = catalogue.objects["User"]
            current = (stamp, record_table(definition), definition.id)
            self._user_table = current
        return current

    async def _page(self, after: UUID | None, only: UUID | None) -> tuple[UUID, ...]:
        async with self._engine.begin() as connection:
            await connection.execute(
                select(func.pg_advisory_xact_lock_shared(CALCULATION_LOCK))
            )
            stamp, user, object_id = await self._table(connection)
            query = (
                select(user.c.record_id, func.coalesce(preferences.c.version, 0))
                .join(identity_table, identity_table.c.id == user.c.record_id)
                .outerjoin(preferences, preferences.c.user_id == user.c.record_id)
                .where(
                    identity_table.c.object_id == object_id,
                    identity_table.c.deleted_at.is_(None),
                    user.c.blockedAt.is_(None),
                )
                .order_by(user.c.record_id)
                .limit(_PAGE_SIZE)
            )
            if after is not None:
                query = query.where(user.c.record_id > after)
            if only is not None:
                query = query.where(user.c.record_id == only)
            rows = (await connection.execute(query)).all()
            actors = tuple(cast("UUID", row[0]) for row in rows)
            if not actors:
                return ()
            locks = sorted({preference_lock_key(actor) for actor in actors})
            lock_key = func.unnest(array(locks, type_=Integer)).column_valued(
                "preference_lock_key"
            )
            await connection.execute(
                select(func.pg_advisory_xact_lock_shared(PREFERENCE_LOCK, lock_key))
            )
            # Read again after waiting for private preference writers: the
            # preceding READ COMMITTED statement may have seen their old state.
            epoch, baseline = await preference_baseline(connection)
            versions = {
                cast("UUID", row[0]): int(row[1]) + epoch
                for row in (await connection.execute(query)).all()
            }
            await self._prepare(connection, stamp, versions, baseline)
            current_actors = tuple(versions)
            for offset in range(0, len(current_actors), _REDIS_BATCH):
                await asyncio.gather(
                    *(
                        self._publish(actor, self._entries[actor])
                        for actor in current_actors[offset : offset + _REDIS_BATCH]
                    )
                )
            return actors

    async def _prepare(
        self,
        connection: AsyncConnection,
        stamp: AppliedPublicationStamp,
        versions: dict[UUID, int],
        baseline: dict[str, object],
    ) -> None:
        changed = [
            actor
            for actor, version in versions.items()
            if actor not in self._entries
            or self._entries[actor].version != version
            or self._entries[actor].stamp != stamp
        ]
        if not changed:
            return
        stored = {
            cast("UUID", row[0]): cast("str", row[1])
            for row in (
                await connection.execute(
                    select(preferences.c.user_id, preferences.c.values_json).where(
                        preferences.c.user_id.in_(changed)
                    )
                )
            ).all()
        }
        for actor in changed:
            values = (
                baseline
                if actor not in stored
                else effective_preferences(json.loads(stored[actor]), baseline)
            )
            self._entries[actor] = _entry(
                actor, PreferenceState(versions[actor], values), stamp
            )

    async def _publish(self, actor: UUID, entry: _Entry) -> None:
        key = preference_payload_key(actor, entry.version, entry.stamp)
        if entry.payload is None:
            entry.payload = await self._cache.get(key)
            if entry.payload is None:
                self._entries.pop(actor, None)
                self._revisions = None
                raise ConfigurationUnavailableError
        if time.monotonic() >= entry.renew_after:
            if not await self._cache.put(key, entry.payload, ttl_seconds=_PAYLOAD_TTL):
                raise ConfigurationUnavailableError
            entry.renew_after = time.monotonic() + _PAYLOAD_TTL / 2
        for _ in range(2):
            expected = await self._publications.read(preference_pointer(actor))
            if await self._publications.publish(
                preference_pointer(actor),
                expected,
                entry.pointer,
                (key,),
                ttl_ms=_POINTER_TTL_MS,
            ):
                entry.payload = None
                return
            if not await self._cache.put(key, entry.payload, ttl_seconds=_PAYLOAD_TTL):
                break
        raise ConfigurationUnavailableError
