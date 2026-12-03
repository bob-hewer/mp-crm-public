"""Bounded optional cache I/O; callers retain the authoritative read/write path."""

import asyncio
import math

from mp_crm.core.cache.i_backend import CacheBackendError, ICacheBackend
from mp_crm.core.cache.key import CacheKey, validate_namespace
from mp_crm.core.cache.metrics import CacheMetrics

_MAX_TTL_MS = (1 << 63) - 1


def _ttl_ms(seconds: float) -> int:
    if not math.isfinite(seconds) or seconds <= 0:
        message = "Cache TTL must be a finite positive duration"
        raise ValueError(message)
    if seconds > _MAX_TTL_MS / 1000:
        message = "Cache TTL exceeds the backend duration limit"
        raise ValueError(message)
    milliseconds = math.ceil(seconds * 1000)
    if milliseconds > _MAX_TTL_MS:
        message = "Cache TTL exceeds the backend duration limit"
        raise ValueError(message)
    return milliseconds


class SharedCache:
    def __init__(
        self,
        backend: ICacheBackend,
        deployment: str,
        timeout_seconds: float,
    ) -> None:
        self._backend = backend
        self._deployment = validate_namespace(deployment)
        if not math.isfinite(timeout_seconds) or timeout_seconds <= 0:
            message = "Cache I/O timeout must be a finite positive duration"
            raise ValueError(message)
        self._timeout = timeout_seconds
        self._hits = 0
        self._misses = 0
        self._errors = 0

    async def get(self, key: CacheKey) -> bytes | None:
        storage_key = key.storage_key(self._deployment)
        try:
            async with asyncio.timeout(self._timeout):
                value = await self._backend.get(storage_key)
        except (CacheBackendError, TimeoutError):
            self._errors += 1
            return None
        if value is None:
            self._misses += 1
        else:
            self._hits += 1
        return value

    async def put(self, key: CacheKey, value: bytes, *, ttl_seconds: float) -> bool:
        milliseconds = _ttl_ms(ttl_seconds)
        storage_key = key.storage_key(self._deployment)
        try:
            async with asyncio.timeout(self._timeout):
                return await self._backend.put(storage_key, value, milliseconds)
        except (CacheBackendError, TimeoutError):
            self._errors += 1
            return False

    async def invalidate(self, key: CacheKey) -> bool:
        """Remove one exact revision; no namespace scan or mass key deletion."""
        storage_key = key.storage_key(self._deployment)
        try:
            async with asyncio.timeout(self._timeout):
                return await self._backend.invalidate(storage_key)
        except (CacheBackendError, TimeoutError):
            self._errors += 1
            return False

    def metrics(self) -> CacheMetrics:
        return CacheMetrics(self._hits, self._misses, self._errors)
