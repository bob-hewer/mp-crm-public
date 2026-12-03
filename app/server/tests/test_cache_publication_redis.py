"""Real Redis proves atomic candidate publication and dependency lease fences."""

import asyncio
import os
from urllib.parse import unquote, urlsplit
from uuid import uuid4

import pytest
from redis.asyncio import Redis

from mp_crm.cache.redis_backend import RedisCacheBackend
from mp_crm.core.cache.key import CacheKey
from mp_crm.core.cache.publication import PublicationStore
from mp_crm.core.config import Settings

_REDIS_URL = os.environ.get("MP_CRM_TEST_REDIS_URL")
_CANDIDATES = 20


def test_parallel_producers_share_bounded_pool_without_dropping_writes() -> None:
    if not _REDIS_URL:
        pytest.skip("Set MP_CRM_TEST_REDIS_URL to disposable Redis")
    settings = Settings.model_validate(
        {
            "cache_redis_url": _REDIS_URL,
            "cache_max_connections": 1,
            "cache_timeout_seconds": 1,
        }
    )

    async def scenario() -> None:
        backend = RedisCacheBackend(settings)
        keys = [f"pool-test:{uuid4()}" for _ in range(_CANDIDATES)]
        try:
            assert all(
                await asyncio.gather(
                    *(backend.put(key, b"ready", 10000) for key in keys)
                )
            )
            assert await asyncio.gather(*(backend.get(key) for key in keys)) == [
                b"ready"
            ] * len(keys)
        finally:
            await backend.close()

    asyncio.run(scenario())


def test_atomic_cas_dependencies_expiry_and_recovery() -> None:
    url = _REDIS_URL
    if not url:
        pytest.skip("Set MP_CRM_TEST_REDIS_URL to disposable Redis")

    async def scenario() -> None:
        deployment = "publication-" + uuid4().hex
        backend = RedisCacheBackend(Settings.model_validate({"cache_redis_url": url}))
        store = PublicationStore(backend, deployment, 1)
        pointer = CacheKey("publication", "ready", "v1")
        dependency = CacheKey("prepared", "metadata", "generation1")
        missing = CacheKey("prepared", "policy", "missing")
        short = CacheKey("prepared", "policy", "short")
        keys = tuple(
            key.storage_key(deployment) for key in (pointer, dependency, missing, short)
        )
        parsed = urlsplit(url)
        persistent = Redis(
            host=parsed.hostname or "localhost",
            port=parsed.port or 6379,
            db=int(parsed.path[1:] or "0"),
            username=unquote(parsed.username) if parsed.username else None,
            password=unquote(parsed.password) if parsed.password else None,
            ssl=parsed.scheme == "rediss",
        )
        try:
            assert await store.read(pointer) is None
            assert not await store.publish(
                pointer, None, b"incomplete", (dependency,), ttl_ms=1000
            )
            assert await store.read(pointer) is None
            assert await backend.put(
                dependency.storage_key(deployment), b"prepared", 10_000
            )
            candidates = [str(i).encode() for i in range(_CANDIDATES)]
            results = await asyncio.gather(
                *(
                    store.publish(pointer, None, value, (dependency,), ttl_ms=1000)
                    for value in candidates
                )
            )
            assert sum(results) == 1
            winner = candidates[results.index(True)]
            assert await store.read(pointer) == winner
            # A slower candidate cannot replace an already published generation.
            assert not await store.publish(
                pointer, None, b"old", (dependency,), ttl_ms=1000
            )
            assert not await store.publish(
                pointer, b"wrong", b"new", (dependency,), ttl_ms=1000
            )
            assert not await store.publish(
                pointer, winner, b"new", (dependency, missing), ttl_ms=1000
            )
            assert await backend.put(short.storage_key(deployment), b"short-lived", 500)
            assert not await store.publish(
                pointer, winner, b"new", (dependency, short), ttl_ms=1000
            )
            assert await store.read(pointer) == winner
            assert await backend.put(short.storage_key(deployment), b"expiring", 20)
            await asyncio.sleep(0.05)
            assert not await store.publish(
                pointer, winner, b"expired-dependency", (short,), ttl_ms=1000
            )
            assert await store.read(pointer) == winner
            # None and an existing empty byte value are distinct expected states.
            assert await store.publish(pointer, winner, b"", (dependency,), ttl_ms=1000)
            assert not await store.publish(
                pointer, None, b"absent", (dependency,), ttl_ms=1000
            )
            assert await store.publish(
                pointer, b"", b"expiring", (dependency,), ttl_ms=30
            )
            await asyncio.sleep(0.08)
            assert await store.read(pointer) is None
            # Only an explicit producer can recover an expired publication.
            assert not await store.publish(
                pointer, b"expiring", b"stale", (dependency,), ttl_ms=1000
            )
            assert await store.publish(
                pointer, None, b"recovered", (dependency,), ttl_ms=1000
            )
            # Persistent dependency TTL=-1 is valid for a bounded ready pointer.
            await persistent.set(short.storage_key(deployment), b"persistent")
            assert await store.publish(
                pointer, b"recovered", b"persistent-ready", (short,), ttl_ms=1000
            )
            assert await store.read(pointer) == b"persistent-ready"
        finally:
            for key in keys:
                await backend.invalidate(key)
            await persistent.aclose()
            await backend.close()

    asyncio.run(scenario())


def test_source_fence_survives_ready_expiry_and_rejects_late_publishers() -> None:
    url = _REDIS_URL
    if not url:
        pytest.skip("Set MP_CRM_TEST_REDIS_URL to disposable Redis")

    async def scenario() -> None:
        deployment = "fenced-" + uuid4().hex
        backend = RedisCacheBackend(Settings.model_validate({"cache_redis_url": url}))
        store = PublicationStore(backend, deployment, 1)
        pointer = CacheKey("session-ready", "observer", "active-v2")
        fence = CacheKey("session-ready", "source-fence", "v1")
        try:
            assert await store.publish_fenced(
                pointer, b"new", (), ttl_ms=30, fence=fence, generation=b"002"
            )
            assert not await store.publish_fenced(
                pointer, b"old", (), ttl_ms=1000, fence=fence, generation=b"001"
            )
            await asyncio.sleep(0.06)
            assert await store.read(pointer) is None
            assert not await store.publish_fenced(
                pointer, b"old", (), ttl_ms=1000, fence=fence, generation=b"001"
            )
            assert await store.publish_fenced(
                pointer, b"new", (), ttl_ms=1000, fence=fence, generation=b"002"
            )
            assert await store.read(pointer) == b"new"
        finally:
            for key in (pointer, fence):
                await backend.invalidate(key.storage_key(deployment))
            await backend.close()

    asyncio.run(scenario())
