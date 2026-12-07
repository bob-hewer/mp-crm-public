"""Publication-owned refresh scheduling; readers never start this worker."""

import asyncio
import logging
import math
from collections.abc import Awaitable, Callable
from contextlib import suppress

_LOGGER = logging.getLogger(__name__)
_DRAIN_SECONDS = 0.25


class PreparedRefreshLoop:
    """Serialize change callbacks and independent renewal/recovery checks.

    The callback must check its authoritative revision before rebuilding. A
    periodic invocation renews readiness, not permission to recompile unchanged
    inputs. Failed renewal is deliberately not hidden by extending a ready lease.
    """

    def __init__(
        self,
        refresh: Callable[[], Awaitable[None]],
        *,
        interval_seconds: float = 0.25,
    ) -> None:
        if not math.isfinite(interval_seconds) or interval_seconds <= 0:
            message = "Refresh interval must be finite and positive"
            raise ValueError(message)
        self._refresh = refresh
        self._interval = interval_seconds
        self._lock = asyncio.Lock()
        self._worker: asyncio.Task[None] | None = None
        self._changes: set[asyncio.Task[None]] = set()
        self._closed = False
        self._idle = asyncio.Event()
        self._idle.set()

    async def start(self) -> None:
        if self._closed or self._worker is not None:
            message = "Prepared refresh loop is already started or closed"
            raise RuntimeError(message)
        await self._serialized_refresh()
        self._worker = asyncio.create_task(self._run())

    async def _serialized_refresh(self) -> None:
        async with self._lock:
            if self._closed:
                raise asyncio.CancelledError
            self._idle.clear()
            try:
                await self._refresh()
            finally:
                self._idle.set()

    async def request_refresh(self) -> None:
        """Called by a committed change, never by a cache reader.

        Do not join an earlier in-flight refresh: it may have sampled the source
        before this change committed. Cancellation of the HTTP writer must not
        cancel publication of an already committed change.
        """
        if self._closed:
            message = "Prepared refresh loop is closed"
            raise RuntimeError(message)
        task = asyncio.create_task(self._serialized_refresh())
        self._changes.add(task)
        task.add_done_callback(self._changes.discard)
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError:
            # shield removes its result observer when the outer writer is
            # cancelled. Keep publication alive, but own its eventual failure.
            task.add_done_callback(self._observe_detached)
            raise

    @staticmethod
    def _observe_detached(task: asyncio.Task[None]) -> None:
        if task.cancelled():
            return
        error = task.exception()
        if error is not None:
            _LOGGER.error(
                "Committed publication failed after its writer was cancelled",
                exc_info=(type(error), error, error.__traceback__),
            )

    async def _run(self) -> None:
        failed = False
        while not self._closed:
            await asyncio.sleep(self._interval)
            if self._closed:
                return
            try:
                await self._serialized_refresh()
            except Exception:
                if self._closed:
                    return
                if not failed:
                    _LOGGER.exception("Prepared publication renewal failed")
                failed = True
            else:
                if failed:
                    _LOGGER.info("Prepared publication renewal recovered")
                failed = False

    async def close(self) -> None:
        self._closed = True
        # Let an active refresh release its connection normally. An immediate
        # cancellation can race PostgreSQL starting the first statement.
        try:
            with suppress(TimeoutError):
                async with asyncio.timeout(_DRAIN_SECONDS):
                    await self._idle.wait()
        finally:
            tasks = tuple(self._changes)
            if self._worker is not None:
                tasks += (self._worker,)
            for task in tasks:
                task.cancel()
            joined = asyncio.gather(*tasks, return_exceptions=True)
            try:
                await asyncio.shield(joined)
            finally:
                # The pool owner may dispose it as soon as close returns.
                await joined
                self._changes.clear()
                self._worker = None
