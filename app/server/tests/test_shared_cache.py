"""Revision isolation, bounded failure and cancellation at the cache port."""

import asyncio

import pytest

from mp_crm.core.cache import CacheKey, CacheMetrics, SharedCache
from mp_crm.core.cache.i_backend import CacheBackendError, DisabledCacheBackend


class MemoryBackend:
    def __init__(self) -> None:
        self.values: dict[str, bytes] = {}
        self.ttls: dict[str, int] = {}

    async def get(self, key: str) -> bytes | None:
        return self.values.get(key)

    async def put(self, key: str, value: bytes, ttl_ms: int) -> bool:
        self.values[key] = value
        self.ttls[key] = ttl_ms
        return True

    async def invalidate(self, key: str) -> bool:
        self.values.pop(key, None)
        return True


class UnavailableBackend:
    async def get(self, _key: str, /) -> bytes | None:
        raise CacheBackendError

    async def put(self, _key: str, _value: bytes, _ttl_ms: int, /) -> bool:
        raise CacheBackendError

    async def invalidate(self, _key: str, /) -> bool:
        raise CacheBackendError


class WaitingBackend(UnavailableBackend):
    def __init__(self) -> None:
        self.started = asyncio.Event()
        self.cancelled = asyncio.Event()

    async def get(self, _key: str, /) -> bytes | None:
        self.started.set()
        try:
            await asyncio.Future[None]()
        finally:
            self.cancelled.set()
        return None


class DefectiveBackend(UnavailableBackend):
    async def get(self, _key: str, /) -> bytes | None:
        message = "Unexpected consumer/backend programming error"
        raise ValueError(message)


def test_revision_namespace_and_deployment_isolate_values() -> None:
    async def scenario() -> None:
        backend = MemoryBackend()
        first = SharedCache(backend, "one", 1)
        second = SharedCache(backend, "two", 1)
        previous = CacheKey("labels", "person@example.test", "1")
        current = CacheKey("labels", "person@example.test", "2")
        other = CacheKey("metadata", "person@example.test", "2")
        assert await first.put(current, b"current", ttl_seconds=5)
        # A delayed writer of an older revision cannot overwrite this value.
        assert await first.put(previous, b"previous", ttl_seconds=5)
        assert await first.get(current) == b"current"
        assert await first.get(other) is None
        assert await second.get(current) is None
        assert await first.invalidate(previous)
        assert await first.get(previous) is None
        assert await first.get(current) == b"current"
        assert "person@example.test" not in current.storage_key("one")
        assert first.metrics() == CacheMetrics(hits=2, misses=2, errors=0)

    asyncio.run(scenario())


def test_empty_payload_is_a_hit_and_ttl_is_always_bounded() -> None:
    async def scenario() -> None:
        backend = MemoryBackend()
        cache = SharedCache(backend, "test", 1)
        key = CacheKey("probe", "record", "revision")
        assert await cache.put(key, b"", ttl_seconds=0.0001)
        assert backend.ttls[key.storage_key("test")] == 1
        assert await cache.get(key) == b""
        assert cache.metrics() == CacheMetrics(hits=1, misses=0, errors=0)

    asyncio.run(scenario())


@pytest.mark.parametrize("ttl", [0, -1, float("nan"), float("inf"), 1e308])
def test_invalid_ttl_does_not_reach_backend(ttl: float) -> None:
    async def scenario() -> None:
        backend = MemoryBackend()
        cache = SharedCache(backend, "test", 1)
        with pytest.raises(ValueError, match="Cache TTL"):
            await cache.put(CacheKey("probe", "record", "1"), b"value", ttl_seconds=ttl)
        assert backend.values == {}

    asyncio.run(scenario())


def test_disabled_backend_is_a_miss_and_never_claims_a_write() -> None:
    async def scenario() -> None:
        cache = SharedCache(DisabledCacheBackend(), "test", 1)
        key = CacheKey("probe", "record", "1")
        assert await cache.get(key) is None
        assert not await cache.put(key, b"value", ttl_seconds=1)
        assert not await cache.invalidate(key)
        assert cache.metrics() == CacheMetrics(hits=0, misses=1, errors=0)

    asyncio.run(scenario())


def test_backend_failures_allow_authoritative_fallback() -> None:
    async def scenario() -> None:
        cache = SharedCache(UnavailableBackend(), "test", 1)
        key = CacheKey("probe", "record", "1")
        cached = await cache.get(key)
        result = cached if cached is not None else b"authoritative"
        assert result == b"authoritative"
        assert not await cache.put(key, result, ttl_seconds=1)
        assert not await cache.invalidate(key)
        assert cache.metrics() == CacheMetrics(hits=0, misses=0, errors=3)

    asyncio.run(scenario())


def test_timeout_cancels_backend_io_instead_of_leaving_background_work() -> None:
    async def scenario() -> None:
        backend = WaitingBackend()
        cache = SharedCache(backend, "test", 0.01)
        assert await cache.get(CacheKey("probe", "record", "1")) is None
        assert backend.cancelled.is_set()
        assert cache.metrics() == CacheMetrics(hits=0, misses=0, errors=1)

    asyncio.run(scenario())


def test_caller_cancellation_propagates_and_does_not_count_as_backend_failure() -> None:
    async def scenario() -> None:
        backend = WaitingBackend()
        cache = SharedCache(backend, "test", 1)
        task = asyncio.create_task(cache.get(CacheKey("probe", "record", "1")))
        await backend.started.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert backend.cancelled.is_set()
        assert cache.metrics() == CacheMetrics(hits=0, misses=0, errors=0)

    asyncio.run(scenario())


def test_unexpected_errors_are_not_masked_as_cache_misses() -> None:
    async def scenario() -> None:
        cache = SharedCache(DefectiveBackend(), "test", 1)
        with pytest.raises(ValueError, match="programming error"):
            await cache.get(CacheKey("probe", "record", "1"))

    asyncio.run(scenario())


@pytest.mark.parametrize("namespace", ["", "contains:colon", "wild*card", "x" * 65])
def test_invalid_namespace_is_rejected(namespace: str) -> None:
    with pytest.raises(ValueError, match="namespace"):
        CacheKey(namespace, "record", "1")


@pytest.mark.parametrize(("identity", "revision"), [("", "1"), ("record", "")])
def test_key_requires_explicit_identity_and_revision(
    identity: str, revision: str
) -> None:
    with pytest.raises(ValueError, match="identity and revision"):
        CacheKey("probe", identity, revision)
