"""Observe real cache readiness and request SQL in integration tests."""

import asyncio
from collections.abc import Generator
from contextlib import contextmanager

from pydantic import SecretStr
from redis.asyncio import from_url
from sqlalchemy import event
from sqlalchemy.engine import Connection, Engine, ExecutionContext

from mp_crm.cache.redis_backend import RedisCacheBackend
from mp_crm.core.cache.publication import PublicationStore
from mp_crm.core.cache.shared import SharedCache
from mp_crm.core.config import Settings
from mp_crm.core.execution.profiling import current_profile


def redis_publication(
    url: str, namespace: str, *, settings: Settings | None = None
) -> tuple[RedisCacheBackend, SharedCache, PublicationStore]:
    """Use one I/O budget for the healthy transport and its publication clients."""
    settings = (settings or Settings.model_validate({})).model_copy(
        update={"cache_redis_url": SecretStr(url), "cache_timeout_seconds": 1}
    )
    backend = RedisCacheBackend(settings)
    return (
        backend,
        SharedCache(backend, namespace, settings.cache_timeout_seconds),
        PublicationStore(backend, namespace, settings.cache_timeout_seconds),
    )


def _capture_sql(
    _connection: Connection,
    _cursor: object,
    statement: str,
    _parameters: object,
    context: ExecutionContext,
    _executemany: bool,  # noqa: FBT001 - SQLAlchemy event signature
) -> None:
    if (profile := current_profile()) is not None:
        profile.sql_started(context, statement)


@contextmanager
def capture_request_sql() -> Generator[None]:
    """Observe all engines without adding a nested HTTP request profile."""
    installed = event.contains(Engine, "before_cursor_execute", _capture_sql)
    if not installed:
        event.listen(Engine, "before_cursor_execute", _capture_sql)
    try:
        yield
    finally:
        if not installed:
            event.remove(Engine, "before_cursor_execute", _capture_sql)


_MISSING_KEY = -2


async def wait_for_redis_expiry(url: str, key: str, max_ttl_ms: int) -> None:
    """Check the stored TTL and wait on the Redis clock for the same deadline."""
    async with from_url(url) as probe, asyncio.timeout(5):
        remaining = await probe.pttl(key)
        assert remaining == _MISSING_KEY or 0 <= remaining <= max_ttl_ms
        deadline = await probe.pexpiretime(key)
        while (observed := await probe.pexpiretime(key)) != _MISSING_KEY:
            assert deadline > 0
            assert observed == deadline
            await asyncio.sleep(0.025)
