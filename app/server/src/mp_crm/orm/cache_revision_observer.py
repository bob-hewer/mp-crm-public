"""One APP polling owner for cheap durable producer revisions."""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Awaitable, Callable, Mapping
from contextlib import AsyncExitStack
from types import MappingProxyType
from typing import TYPE_CHECKING

from mp_crm.core.configuration.errors import ConfigurationUnavailableError
from mp_crm.orm.execution.cache_revisions import read_revisions

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

    from mp_crm.orm.execution.cache_revisions import CacheDomain

_INTERVAL_SECONDS = 0.25
_MAX_AGE_SECONDS = 0.5
_MIN_RESERVED_CAPACITY = 3  # Presence owner, observer, and an ordinary operation.
_LOGGER = logging.getLogger(__name__)
type RevisionReader = Callable[[], Awaitable[Mapping[CacheDomain, int]]]


class CacheRevisionObserver:
    """Only startup owns the worker; current() never consults SQL or refreshes."""

    def __init__(self, engine: AsyncEngine, *, capacity: int = 2) -> None:
        self._engine = engine
        self._reserve_connection = capacity >= _MIN_RESERVED_CAPACITY
        self._snapshot: tuple[float, Mapping[CacheDomain, int]] | None = None
        self._next_sample = asyncio.Event()
        self._sample_requested = asyncio.Event()
        self._failed = False
        self._worker: asyncio.Task[None] | None = None

    async def start(self) -> None:
        if self._worker is not None:
            message = "Cache revision observer is already running"
            raise RuntimeError(message)
        await self._sample()
        self._worker = asyncio.create_task(self._run())

    async def close(self) -> None:
        if self._worker is not None:
            self._worker.cancel()
            await asyncio.gather(self._worker, return_exceptions=True)
            self._worker = None
        self._snapshot = None
        self._next_sample.set()
        self._next_sample = asyncio.Event()

    async def after_commit(self) -> None:
        """Wait for a revision sample started after the acknowledged commit."""
        committed = time.monotonic()
        self._sample_requested.set()
        async with asyncio.timeout(3):
            while self._snapshot is None or self._snapshot[0] < committed:
                await self._next_sample.wait()

    async def current(self) -> Mapping[CacheDomain, int]:
        snapshot = self._snapshot
        if (
            snapshot
            and time.monotonic() - snapshot[0] > _MAX_AGE_SECONDS
            and self._worker is not None
            and not self._failed
        ):
            # Under load the owner can be ready to sample while requests resume
            # first. Join its next sample without issuing SQL or using stale ACLs.
            try:
                async with asyncio.timeout(_MAX_AGE_SECONDS):
                    await self._next_sample.wait()
            except TimeoutError:
                raise ConfigurationUnavailableError from None
            snapshot = self._snapshot
        if snapshot is None or time.monotonic() - snapshot[0] > _MAX_AGE_SECONDS:
            raise ConfigurationUnavailableError
        return snapshot[1]

    async def _sample(
        self, connection: AsyncConnection | None = None, *, started: float | None = None
    ) -> None:
        # Timestamp the beginning, not end, so delayed SQL cannot certify stale
        # values as freshly observed after a long connection/network wait.
        started = time.monotonic() if started is None else started
        async with AsyncExitStack() as cleanup:
            if connection is None:
                connection = await cleanup.enter_async_context(self._engine.connect())
                await connection.execution_options(isolation_level="AUTOCOMMIT")
            # This single SELECT owns no multi-statement snapshot or locks.
            # Avoid a BEGIN/ROLLBACK protocol exchange on every 250 ms sample;
            # SQLAlchemy restores the pool connection's isolation on return.
            async with connection.begin():
                revisions = await read_revisions(connection)
        self._snapshot = (started, MappingProxyType(revisions))
        self._next_sample.set()
        self._next_sample = asyncio.Event()

    async def _run(self) -> None:
        async with AsyncExitStack() as ownership:
            connection: AsyncConnection | None = None
            while True:
                try:
                    async with asyncio.timeout(_INTERVAL_SECONDS):
                        await self._sample_requested.wait()
                except TimeoutError:
                    pass
                self._sample_requested.clear()
                try:
                    async with asyncio.timeout(_MAX_AGE_SECONDS):
                        started = time.monotonic()
                        if self._reserve_connection and connection is None:
                            connection = await ownership.enter_async_context(
                                self._engine.connect()
                            )
                            await connection.execution_options(
                                isolation_level="AUTOCOMMIT"
                            )
                        await self._sample(connection, started=started)
                except Exception:
                    # Discard a failed owner before reacquisition; the old sample
                    # expires naturally and never certifies the replacement.
                    await ownership.aclose()
                    connection = None
                    if not self._failed:
                        _LOGGER.exception("Cache revision observer failed")
                    self._failed = True
                    self._next_sample.set()
                    self._next_sample = asyncio.Event()
                else:
                    if self._failed:
                        _LOGGER.info("Cache revision observer recovered")
                    self._failed = False
