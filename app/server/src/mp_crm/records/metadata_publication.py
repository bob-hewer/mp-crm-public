"""Producer-owned metadata leases and SQL-free consumption of prepared results."""

from __future__ import annotations

import asyncio
import json
import math
import time
from dataclasses import dataclass
from typing import TYPE_CHECKING, cast

from sqlalchemy import func, select

from mp_crm.core.cache.key import CacheKey
from mp_crm.core.cache.refresh import PreparedRefreshLoop
from mp_crm.core.configuration.errors import ConfigurationUnavailableError
from mp_crm.orm.calculations.locking import CALCULATION_LOCK
from mp_crm.records.catalogue_cache import freeze_catalogue
from mp_crm.records.models import AppliedPublicationStamp
from mp_crm.records.operation_scope import record_roots
from mp_crm.records.prepared_codec import decode_prepared, prepared_key
from mp_crm.records.publication_context import (
    MetadataPublicationChangedError,
    required_metadata_stamp,
)

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Mapping

    from sqlalchemy.ext.asyncio import AsyncEngine

    from mp_crm.calculations.catalogue import CalculationCatalogue
    from mp_crm.core.cache.publication import PublicationStore
    from mp_crm.core.cache.shared import SharedCache
    from mp_crm.orm.execution.cache_revisions import CacheDomain
    from mp_crm.records.registry import Registry

METADATA_POINTER = CacheKey("metadata-publication", "ready", "v1")
_LEASE_MS = 500
_RETRY_SECONDS = 0.025
_MAX_REFRESH_ATTEMPTS = 3


def encode_metadata_pointer(stamp: AppliedPublicationStamp) -> bytes:
    return json.dumps(
        [1, stamp.generation, stamp.source_revision, stamp.identity_revision],
        separators=(",", ":"),
    ).encode()


def decode_metadata_pointer(payload: bytes | None) -> AppliedPublicationStamp | None:
    if payload is None:
        return None
    try:
        raw = cast("object", json.loads(payload))
        if not isinstance(raw, list):
            return None
        parts = cast("list[object]", raw)
        expected_parts = 4
        if len(parts) != expected_parts or type(parts[0]) is not int or parts[0] != 1:
            return None
        return AppliedPublicationStamp(
            cast("int", parts[1]), cast("str", parts[2]), cast("str", parts[3])
        )
    except (ValueError, TypeError, RecursionError):
        return None


@dataclass(frozen=True, slots=True)
class MetadataPublicationOptions:
    lease_ms: int = _LEASE_MS
    payload_ttl_seconds: float = 300
    wait_seconds: float = 5


_DEFAULT_OPTIONS = MetadataPublicationOptions()


class MetadataPublication:
    """Only the explicit loop/change callbacks consult the authoritative database."""

    def __init__(
        self,
        registry: Registry,
        engine: AsyncEngine,
        cache: SharedCache,
        store: PublicationStore,
        *,
        options: MetadataPublicationOptions = _DEFAULT_OPTIONS,
    ) -> None:
        lease_ms = options.lease_ms
        payload_ttl_seconds = options.payload_ttl_seconds
        wait_seconds = options.wait_seconds
        if type(lease_ms) is not int or not 0 < lease_ms <= _LEASE_MS:
            message = "Metadata publication lease must be at most half a second"
            raise ValueError(message)
        if (
            not math.isfinite(payload_ttl_seconds)
            or payload_ttl_seconds <= lease_ms / 1000
        ):
            message = "Prepared payload lifetime must exceed its publication lease"
            raise ValueError(message)
        if not math.isfinite(wait_seconds) or wait_seconds <= 0:
            message = "Metadata readiness timeout must be finite and positive"
            raise ValueError(message)
        self._registry, self._engine = registry, engine
        self._cache, self._store = cache, store
        self._lease_ms = lease_ms
        self._payload_ttl = payload_ttl_seconds
        self._wait_seconds = wait_seconds
        self._revision_reader: (
            Callable[[], Awaitable[Mapping[CacheDomain, int]]] | None
        ) = None
        self._observed_revision: int | None = None
        self._published_pointer: bytes | None = None
        self._renew_after = 0.0
        self._renewed_stamp: AppliedPublicationStamp | None = None
        self._read_ready: (
            tuple[AppliedPublicationStamp, CalculationCatalogue] | None
        ) = None
        self._restore_lock = asyncio.Lock()
        self._loop = PreparedRefreshLoop(
            # Renew halfway through the same short lease. Committed changes
            # still request immediate refresh; reads never renew readiness.
            self._refresh,
            interval_seconds=min(0.25, lease_ms / 2000),
        )
        registry.configure_metadata_cache(cache, ttl_seconds=payload_ttl_seconds)
        registry.configure_publication(self)

    def configure_revision_reader(
        self, reader: Callable[[], Awaitable[Mapping[CacheDomain, int]]]
    ) -> None:
        self._revision_reader = reader

    async def start(self) -> None:
        await self._loop.start()

    async def refresh(self) -> None:
        """Awaited after committed metadata changes; never called by a reader."""
        await self._loop.request_refresh()

    async def close(self) -> None:
        await self._loop.close()
        await self._registry.close()
        self._read_ready = None

    async def _refresh(self) -> None:
        revision = (
            (await self._revision_reader())["metadata"]
            if self._revision_reader is not None
            else None
        )
        stamp = self._registry.ready_stamp
        if (
            revision is not None
            and revision == self._observed_revision
            and stamp is not None
            and self._published_pointer is not None
        ):
            await self._renew_payload(stamp)
            # Never read a missing pointer into expected=None here: deliberate
            # pre-DDL invalidation must force the fenced producer path below.
            if await self._store.publish(
                METADATA_POINTER,
                self._published_pointer,
                self._published_pointer,
                (prepared_key(stamp),),
                ttl_ms=self._lease_ms,
            ):
                return
        for _ in range(_MAX_REFRESH_ATTEMPTS):
            await self._registry.warm(self._engine)
            stamp = self._registry.ready_stamp
            if stamp is None:
                raise ConfigurationUnavailableError
            await self._renew_payload(stamp)
            if await self._activate(stamp):
                self._observed_revision = revision
                self._published_pointer = encode_metadata_pointer(stamp)
                return
            # A missing dependency or concurrent publication requires producer
            # retry. The next attempt rechecks source and renews existing bytes.
            self._renew_after = 0
        raise ConfigurationUnavailableError

    async def _renew_payload(self, stamp: AppliedPublicationStamp) -> None:
        if self._renewed_stamp != stamp or time.monotonic() >= self._renew_after:
            renewed = await self._registry.republish_prepared()
            if renewed is None or not renewed[1]:
                raise ConfigurationUnavailableError
            self._renewed_stamp = stamp
            self._renew_after = time.monotonic() + self._payload_ttl / 2

    async def _activate(self, stamp: AppliedPublicationStamp) -> bool:
        expected = await self._store.read(METADATA_POINTER)
        candidate = encode_metadata_pointer(stamp)
        async with self._engine.begin() as connection:
            await connection.execute(
                select(func.pg_advisory_xact_lock_shared(CALCULATION_LOCK))
            )
            current = await self._registry.publication_stamp(connection, strict=True)
            if current != stamp:
                return False
            # This bounded Redis CAS is inside the source fence so a delayed
            # old producer cannot renew its lease after a newer source commit.
            return await self._store.publish(
                METADATA_POINTER,
                expected,
                candidate,
                (prepared_key(stamp),),
                ttl_ms=self._lease_ms,
            )

    async def catalogue(
        self, required_stamp: AppliedPublicationStamp | None = None
    ) -> tuple[AppliedPublicationStamp, CalculationCatalogue]:
        """Read-only prepared consumption; no SQL, source parsing, or cache writes."""
        stamp = await self.ready_stamp(required_stamp)
        return stamp, await self.pinned_catalogue(stamp)

    async def ready_stamp(
        self,
        required_stamp: AppliedPublicationStamp | None = None,
        *,
        wait: bool = True,
    ) -> AppliedPublicationStamp:
        """Bind available prepared metadata before taking a database data fence.

        An ambient transaction may already retain that fence, so it must use the
        nonwaiting check and leave rollback/retry to its actual outer owner.
        """
        bound = required_stamp or required_metadata_stamp()
        try:
            async with asyncio.timeout(self._wait_seconds):
                while True:
                    if bound is not None and record_roots() == frozenset():
                        stamp = bound
                    else:
                        stamp = decode_metadata_pointer(
                            await self._store.read(METADATA_POINTER)
                        )
                        if bound is not None and stamp is not None and bound != stamp:
                            raise MetadataPublicationChangedError
                    if stamp is not None:
                        if self._registry.ready_stamp == stamp:
                            return stamp
                        if await self._restore(stamp) is not None:
                            return stamp
                    if not wait:
                        raise MetadataPublicationChangedError
                    await asyncio.sleep(_RETRY_SECONDS)
        except TimeoutError as error:
            raise ConfigurationUnavailableError from error

    async def verify_current(self, stamp: AppliedPublicationStamp) -> None:
        """Recheck once after acquiring the data fence; never wait while holding it."""
        if decode_metadata_pointer(await self._store.read(METADATA_POINTER)) != stamp:
            raise MetadataPublicationChangedError

    async def pinned_catalogue(
        self, stamp: AppliedPublicationStamp
    ) -> CalculationCatalogue:
        """Share an immutable binding without renewing or awaiting its pointer."""
        prepared = await self._registry.copy_prepared(stamp)
        if prepared is not None:
            self._read_ready = None
            return prepared
        catalogue = await self._restore(stamp)
        if catalogue is None:
            raise MetadataPublicationChangedError
        return catalogue

    async def _restore(
        self, stamp: AppliedPublicationStamp
    ) -> CalculationCatalogue | None:
        async with self._restore_lock:
            if self._read_ready is not None and self._read_ready[0] == stamp:
                return self._read_ready[1]
            payload = await self._cache.get(prepared_key(stamp))
            if payload is None:
                return None
            catalogue = await asyncio.to_thread(decode_prepared, stamp, payload)
            if catalogue is not None:
                catalogue = await asyncio.to_thread(freeze_catalogue, catalogue)
                self._read_ready = (stamp, catalogue)
            return catalogue
