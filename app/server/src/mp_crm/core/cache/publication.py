"""Fail-closed access to an atomically published prepared-generation pointer."""

import asyncio
import math
from collections.abc import Sequence
from typing import Protocol, runtime_checkable

from mp_crm.core.cache.i_backend import CacheBackendError
from mp_crm.core.cache.key import CacheKey, validate_namespace

# Redis Lua numbers are doubles; preserve exact integer duration comparisons.
MAX_PUBLICATION_TTL_MS = (1 << 53) - 1


@runtime_checkable
class IFencedPublicationBackend(Protocol):
    async def publish_fenced(  # noqa: PLR0913 - atomic publication protocol
        self,
        key: str,
        value: bytes,
        dependencies: Sequence[str],
        ttl_ms: int,
        fence: str,
        generation: bytes,
        /,
    ) -> bool: ...


class IPublicationBackend(Protocol):
    """Separate optional capability; the ordinary byte-cache port is unchanged."""

    async def get(self, key: str, /) -> bytes | None: ...

    async def publish(
        self,
        key: str,
        expected: bytes | None,
        value: bytes,
        dependencies: Sequence[str],
        ttl_ms: int,
        /,
    ) -> bool: ...


def validate_publication_ttl(ttl_ms: int) -> None:
    if type(ttl_ms) is not int or not 0 < ttl_ms <= MAX_PUBLICATION_TTL_MS:
        message = "Publication TTL must be a positive exact Lua integer"
        raise ValueError(message)


class PublicationStore:
    """Reads never fill or refresh. Unavailable publication is never ready."""

    def __init__(
        self,
        backend: IPublicationBackend,
        deployment: str,
        timeout_seconds: float,
    ) -> None:
        if not math.isfinite(timeout_seconds) or timeout_seconds <= 0:
            message = "Publication timeout must be a finite positive duration"
            raise ValueError(message)
        self._backend = backend
        self._deployment = validate_namespace(deployment)
        self._timeout = timeout_seconds

    async def read(self, pointer: CacheKey) -> bytes | None:
        try:
            async with asyncio.timeout(self._timeout):
                return await self._backend.get(pointer.storage_key(self._deployment))
        except (CacheBackendError, TimeoutError):
            return None

    async def publish_fenced(  # noqa: PLR0913 - atomic publication protocol
        self,
        pointer: CacheKey,
        value: bytes,
        dependencies: Sequence[CacheKey],
        *,
        ttl_ms: int,
        fence: CacheKey,
        generation: bytes,
    ) -> bool:
        """Persist a monotonic source fence independently of the ready lease."""
        validate_publication_ttl(ttl_ms)
        backend = self._backend
        if not isinstance(backend, IFencedPublicationBackend):
            return False
        try:
            async with asyncio.timeout(self._timeout):
                return await backend.publish_fenced(
                    pointer.storage_key(self._deployment),
                    value,
                    tuple(key.storage_key(self._deployment) for key in dependencies),
                    ttl_ms,
                    fence.storage_key(self._deployment),
                    generation,
                )
        except (CacheBackendError, TimeoutError):
            return False

    async def publish(
        self,
        pointer: CacheKey,
        expected: bytes | None,
        value: bytes,
        dependencies: Sequence[CacheKey],
        *,
        ttl_ms: int,
    ) -> bool:
        validate_publication_ttl(ttl_ms)
        key = pointer.storage_key(self._deployment)
        dependency_keys = tuple(
            dependency.storage_key(self._deployment) for dependency in dependencies
        )
        if key in dependency_keys:
            message = "A publication pointer cannot depend on itself"
            raise ValueError(message)
        try:
            async with asyncio.timeout(self._timeout):
                return await self._backend.publish(
                    key, expected, value, dependency_keys, ttl_ms
                )
        except (CacheBackendError, TimeoutError):
            return False
