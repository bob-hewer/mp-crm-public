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
_CHECKOUT_TIMEOUT_SECONDS = 2.0
_SAMPLE_TIMEOUT_SECONDS = 0.5
_WAIT_FOR_FRESH_SECONDS = 3.0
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
        self._stopping = False
        self._worker: asyncio.Task[None] | None = None

    async def start(self) -> None:
        if self._worker is not None:
            message = "Cache revision observer is already running"
            raise RuntimeError(message)
        self._stopping = False
        self._sample_requested.clear()
        await self._sample()
        self._worker = asyncio.create_task(self._run())

    async def close(self) -> None:
        if self._worker is not None:
            # Let the bounded checkout/read and its connection cleanup finish
            # before the engine owner disposes the pool.
            self._stopping = True
            self._sample_requested.set()
            await self._worker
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

    async def current(
        self, *, wait_for_recovery: bool = False
    ) -> Mapping[CacheDomain, int]:
        snapshot = self._snapshot
        if snapshot is not None and time.monotonic() - snapshot[0] <= _MAX_AGE_SECONDS:
            return snapshot[1]

        if (
            snapshot is None
            or self._worker is None
            or (self._failed and not wait_for_recovery)
        ):
            raise ConfigurationUnavailableError

        # A healthy owner may still be obtaining a connection. Wait for its
        # next fresh sample without issuing SQL or accepting an expired proof.
        try:
            async with asyncio.timeout(_WAIT_FOR_FRESH_SECONDS):
                while wait_for_recovery or not self._failed:
                    snapshot = self._snapshot
                    if snapshot is None:
                        break
                    if time.monotonic() - snapshot[0] <= _MAX_AGE_SECONDS:
                        return snapshot[1]
                    await self._next_sample.wait()
        except TimeoutError:
            raise ConfigurationUnavailableError from None

        raise ConfigurationUnavailableError

    async def _checkout(self, cleanup: AsyncExitStack) -> AsyncConnection:
        async with asyncio.timeout(_CHECKOUT_TIMEOUT_SECONDS):
            connection = await cleanup.enter_async_context(self._engine.connect())
            await connection.execution_options(isolation_level="AUTOCOMMIT")
        return connection

    async def _sample(self, connection: AsyncConnection | None = None) -> None:
        async with AsyncExitStack() as cleanup:
            if connection is None:
                connection = await self._checkout(cleanup)

            # No revision has been observed while acquiring the connection.
            # Timestamp before SQL, never after a potentially delayed query.
            started = time.monotonic()
            async with asyncio.timeout(_SAMPLE_TIMEOUT_SECONDS):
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
                if self._stopping:
                    return
                self._sample_requested.clear()
                try:
                    if self._reserve_connection and connection is None:
                        connection = await self._checkout(ownership)
                    await self._sample(connection)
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
