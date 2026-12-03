"""Publication capability failures and cancellation never fabricate readiness."""

import asyncio
from collections.abc import Sequence

import pytest

from mp_crm.core.cache.i_backend import CacheBackendError
from mp_crm.core.cache.key import CacheKey
from mp_crm.core.cache.publication import PublicationStore

_POINTER = CacheKey("publication", "ready", "v1")


class UnavailablePublication:
    async def get(self, _key: str) -> bytes | None:
        raise CacheBackendError

    async def publish(
        self,
        _key: str,
        _expected: bytes | None,
        _value: bytes,
        _dependencies: Sequence[str],
        _ttl_ms: int,
    ) -> bool:
        raise CacheBackendError


class SlowPublication(UnavailablePublication):
    async def get(self, _key: str) -> bytes | None:
        await asyncio.Event().wait()
        return b"never"

    async def publish(
        self,
        _key: str,
        _expected: bytes | None,
        _value: bytes,
        _dependencies: Sequence[str],
        _ttl_ms: int,
    ) -> bool:
        await asyncio.Event().wait()
        return True


@pytest.mark.parametrize("backend", [UnavailablePublication(), SlowPublication()])
def test_unavailable_or_timed_out_publication_fails_closed(
    backend: UnavailablePublication,
) -> None:
    async def scenario() -> None:
        store = PublicationStore(backend, "test", 0.01)
        assert await store.read(_POINTER) is None
        assert not await store.publish(_POINTER, None, b"new", (), ttl_ms=1000)

    asyncio.run(scenario())


def test_cancellation_propagates_and_invalid_ttl_is_not_dispatched() -> None:
    async def scenario() -> None:
        store = PublicationStore(SlowPublication(), "test", 10)
        task = asyncio.create_task(store.read(_POINTER))
        await asyncio.sleep(0)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        for ttl in (0, -1, True, 1 << 53):
            with pytest.raises(ValueError, match="TTL"):
                await store.publish(_POINTER, None, b"new", (), ttl_ms=ttl)
        with pytest.raises(ValueError, match="itself"):
            await store.publish(_POINTER, None, b"new", (_POINTER,), ttl_ms=1000)

    asyncio.run(scenario())
