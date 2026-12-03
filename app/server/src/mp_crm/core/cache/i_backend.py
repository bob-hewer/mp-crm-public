"""An optional byte cache port, independent of Redis and PostgreSQL."""

from typing import Protocol


class CacheBackendError(RuntimeError):
    """Backend/transport failures that may safely degrade to a cache miss."""

    def __init__(self) -> None:
        super().__init__("Shared cache backend is unavailable")


class ICacheBackend(Protocol):
    async def get(self, key: str, /) -> bytes | None: ...

    async def put(self, key: str, value: bytes, ttl_ms: int, /) -> bool: ...

    async def invalidate(self, key: str, /) -> bool: ...


class DisabledCacheBackend:
    """Explicitly disabled caching does not pretend that a value was stored."""

    async def get(self, _key: str, /) -> bytes | None:
        return None

    async def put(self, _key: str, _value: bytes, _ttl_ms: int, /) -> bool:
        return False

    async def invalidate(self, _key: str, /) -> bool:
        return False
