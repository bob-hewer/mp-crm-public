"""Optional application composition and a disposable real Redis smoke."""

import asyncio
import os
import socket
from time import perf_counter
from uuid import uuid4

import pytest
from pydantic import SecretStr, ValidationError
from redis.asyncio.connection import AbstractConnection, Connection, SSLConnection

from mp_crm.bootstrap.container import create_container
from mp_crm.cache.redis_backend import RedisCacheBackend
from mp_crm.core.cache import CacheKey, CacheMetrics, SharedCache
from mp_crm.core.config import Settings
from tests.prepared_cache_support import wait_for_redis_expiry

_TEST_REDIS_URL = os.environ.get("MP_CRM_TEST_REDIS_URL")


def test_default_composition_does_not_require_redis_or_postgres() -> None:
    async def scenario() -> None:
        container = create_container(Settings.model_validate({"cache_redis_url": ""}))
        try:
            cache = await container.get(SharedCache)
            assert await cache.get(CacheKey("probe", "record", "1")) is None
            assert cache is await container.get(SharedCache)
            assert cache.metrics() == CacheMetrics(hits=0, misses=1, errors=0)
        finally:
            await container.close()

    asyncio.run(scenario())


def test_unavailable_redis_does_not_prevent_composition_or_fallback() -> None:
    async def scenario() -> None:
        # Bind a port without listening, so refusal is deterministic and isolated.
        with socket.socket() as reserved:
            reserved.bind(("127.0.0.1", 0))
            port = reserved.getsockname()[1]
            settings = Settings.model_validate(
                {
                    "cache_redis_url": f"redis://127.0.0.1:{port}/0",
                    "cache_timeout_seconds": 0.05,
                }
            )
            container = create_container(settings)
            try:
                cache = await container.get(SharedCache)
                key = CacheKey("probe", "record", "1")
                before = perf_counter()
                assert await cache.get(key) is None
                assert not await cache.put(key, b"value", ttl_seconds=1)
                assert not await cache.invalidate(key)
                assert perf_counter() - before < 1
                assert cache.metrics() == CacheMetrics(hits=0, misses=0, errors=3)
            finally:
                await container.close()

    asyncio.run(scenario())


@pytest.mark.parametrize(
    "url",
    [
        "http://user:secret-value@example.test/0",
        "redis://user:secret-value@example.test/0?socket_timeout=30",
        "redis://user:secret-value@example.test/0#secret-value",
        "redis://user:secret-value@example.test:0/0",
        "redis://user:secret-value@example.test:70000/0",
        "redis://user:secret-value@example.test/-1",
    ],
)
def test_invalid_cache_url_cannot_override_deadlines_or_expose_credentials(
    url: str,
) -> None:
    with pytest.raises(ValidationError) as caught:
        Settings.model_validate({"cache_redis_url": url})
    assert "secret-value" not in str(caught.value)


def test_valid_cache_settings_hide_redis_credentials() -> None:
    settings = Settings.model_validate(
        {"cache_redis_url": "rediss://user:secret-value@example.test:6379/1"}
    )
    assert "secret-value" not in repr(settings)
    assert settings.cache_redis_url.get_secret_value().startswith("rediss://")


@pytest.mark.parametrize(
    ("dsn", "expected"),
    [
        ("redis://EXAMPLE.test", (Connection, "example.test", 6379, 0, None, None)),
        ("redis://example.test/", (Connection, "example.test", 6379, 0, None, None)),
        (
            "REDISS://us%40er:p%252F%3Ass@[::1]:6380/02",
            (SSLConnection, "::1", 6380, 2, "us@er", "p%2F:ss"),
        ),
        (
            "re\tdis://[fe80::1%25LAN]/٣",
            (Connection, "fe80::1%25LAN", 6379, 3, None, None),
        ),
        (
            "redis://example%2Etest/0",
            (Connection, "example%2Etest", 6379, 0, None, None),
        ),
    ],
)
def test_cache_url_configures_redis_connection(
    dsn: str,
    expected: tuple[type[Connection], str, int, int, str | None, str | None],
) -> None:
    class EndpointProbe(RedisCacheBackend):
        def make_connection(self) -> AbstractConnection:
            return self._pool.make_connection()

    settings = Settings.model_validate({"cache_redis_url": dsn})
    connection = EndpointProbe(settings).make_connection()
    assert isinstance(connection, Connection)
    assert (
        type(connection),
        connection.host,
        connection.port,
        connection.db,
        connection.username,
        connection.password,
    ) == expected


def test_cache_url_with_unparseable_database_has_a_redacted_error() -> None:
    # Superscript two satisfies isdigit(), and int() cannot parse it.
    settings = Settings.model_validate(
        {"cache_redis_url": "redis://user:secret-value@example.test/²"}
    )
    with pytest.raises(
        ValueError, match="Invalid Redis database in cache URL"
    ) as caught:
        RedisCacheBackend(settings)
    assert "secret-value" not in str(caught.value)


def test_cache_pool_rejects_url_options_from_unvalidated_settings() -> None:
    settings = Settings().model_copy(
        update={
            "cache_redis_url": SecretStr(
                "redis://user:secret-value@example.test/3?db=0#secret-value"
            ),
        }
    )
    with pytest.raises(ValueError, match="Redis TCP DSN") as caught:
        RedisCacheBackend(settings)
    assert "secret-value" not in str(caught.value)


def test_real_redis_shares_values_isolates_revisions_and_expires_ttl() -> None:
    # Read at collection: the global autouse fixture clears application settings.
    url = _TEST_REDIS_URL
    if not url:
        pytest.skip("Set MP_CRM_TEST_REDIS_URL to the disposable Redis service")

    async def scenario() -> None:
        settings = Settings.model_validate(
            {
                "cache_redis_url": url,
                "cache_namespace": f"test_{uuid4().hex}",
                "cache_timeout_seconds": 1,
            }
        )
        first = create_container(settings)
        second = create_container(settings)
        try:
            writer = await first.get(SharedCache)
            reader = await second.get(SharedCache)
            current = CacheKey("probe", "record", "2")
            previous = CacheKey("probe", "record", "1")
            expiring = CacheKey("probe", "short", "1")
            assert await reader.get(current) is None
            assert await writer.put(current, b"current", ttl_seconds=2)
            assert await writer.put(previous, b"previous", ttl_seconds=2)
            assert await reader.get(current) == b"current"
            assert await writer.invalidate(previous)
            assert await reader.get(previous) is None
            assert await reader.get(current) == b"current"
            assert await writer.put(expiring, b"", ttl_seconds=0.05)
            assert await reader.get(expiring) == b""
            await wait_for_redis_expiry(
                url, expiring.storage_key(settings.cache_namespace), 50
            )
            assert await reader.get(expiring) is None
            assert reader.metrics() == CacheMetrics(hits=3, misses=3, errors=0)
            assert await writer.invalidate(current)
        finally:
            await second.close()
            await first.close()

    asyncio.run(scenario())
