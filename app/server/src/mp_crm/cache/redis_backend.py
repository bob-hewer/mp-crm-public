"""One lazy async Redis pool, with explicit lifecycle and no automatic retries."""

from collections.abc import Sequence

from redis.asyncio import BlockingConnectionPool, Redis
from redis.asyncio.connection import ConnectKwargs, parse_url
from redis.asyncio.retry import Retry
from redis.backoff import NoBackoff
from redis.exceptions import RedisError

from mp_crm.core.cache.i_backend import CacheBackendError
from mp_crm.core.cache.publication import validate_publication_ttl
from mp_crm.core.config import Settings
from mp_crm.core.config.settings import split_cache_redis_url

_PUBLISH = """
local current = redis.call('GET', KEYS[1])
if ARGV[1] == 'absent' then
    if current ~= false then return 0 end
elseif current == false or current ~= ARGV[2] then
    return 0
end
local lifetime = tonumber(ARGV[4])
for i = 2, #KEYS do
    local ttl = redis.call('PTTL', KEYS[i])
    if ttl ~= -1 and ttl < lifetime then return 0 end
end
redis.call('SET', KEYS[1], ARGV[3], 'PX', ARGV[4])
return 1
"""

_PUBLISH_FENCED = """
local generation = redis.call('GET', KEYS[2])
if generation ~= false and generation > ARGV[3] then return 0 end
local lifetime = tonumber(ARGV[2])
for i = 3, #KEYS do
    local ttl = redis.call('PTTL', KEYS[i])
    if ttl ~= -1 and ttl < lifetime then return 0 end
end
redis.call('SET', KEYS[2], ARGV[3])
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
return 1
"""


def connection_options(raw: str) -> ConnectKwargs:
    url = split_cache_redis_url(raw)
    endpoint = parse_url(url.geturl())
    # redis-py omits db when a nonempty path cannot be converted to an integer.
    if url.path not in {"", "/"} and "db" not in endpoint:
        message = "Invalid Redis database in cache URL"
        raise ValueError(message)
    # Preserve the literal host, including any IPv6 scope, through pool creation.
    host = url.hostname
    if host and "%" in host:
        endpoint["host"] = host
    return endpoint


class RedisCacheBackend:
    def __init__(self, settings: Settings) -> None:
        self._pool = BlockingConnectionPool(
            **connection_options(settings.cache_redis_url.get_secret_value()),
            timeout=settings.cache_timeout_seconds,
            decode_responses=False,
            socket_connect_timeout=settings.cache_timeout_seconds,
            socket_timeout=settings.cache_timeout_seconds,
            max_connections=settings.cache_max_connections,
            retry=Retry(NoBackoff(), 0),
            protocol=3,
        )
        self._client = Redis(connection_pool=self._pool, legacy_responses=False)

    async def get(self, key: str) -> bytes | None:
        try:
            value: object = await self._client.get(key)
        except RedisError:
            raise CacheBackendError from None
        if value is None or isinstance(value, bytes):
            return value
        raise CacheBackendError

    async def put(self, key: str, value: bytes, ttl_ms: int) -> bool:
        try:
            result: object = await self._client.set(key, value, px=ttl_ms)
        except RedisError:
            raise CacheBackendError from None
        if result is True:
            return True
        raise CacheBackendError

    async def invalidate(self, key: str) -> bool:
        try:
            result: object = await self._client.delete(key)
        except RedisError:
            raise CacheBackendError from None
        if result >= 0:
            return True
        raise CacheBackendError

    async def publish(
        self,
        key: str,
        expected: bytes | None,
        value: bytes,
        dependencies: Sequence[str],
        ttl_ms: int,
    ) -> bool:
        """One atomic CAS and dependency lease check using the existing pool."""
        validate_publication_ttl(ttl_ms)
        if key in dependencies:
            message = "A publication pointer cannot depend on itself"
            raise ValueError(message)
        try:
            result: object = await self._client.eval(
                _PUBLISH,
                1 + len(dependencies),
                key,
                *dependencies,
                "absent" if expected is None else "present",
                b"" if expected is None else expected,
                value,
                ttl_ms,
            )
        except RedisError:
            raise CacheBackendError from None
        if type(result) is int and result in (0, 1):
            return result == 1
        raise CacheBackendError

    async def close(self) -> None:
        await self._client.aclose()
        await self._pool.aclose()

    async def publish_fenced(  # noqa: PLR0913 - atomic publication protocol
        self,
        key: str,
        value: bytes,
        dependencies: Sequence[str],
        ttl_ms: int,
        fence: str,
        generation: bytes,
    ) -> bool:
        validate_publication_ttl(ttl_ms)
        try:
            result: object = await self._client.eval(
                _PUBLISH_FENCED,
                2 + len(dependencies),
                key,
                fence,
                *dependencies,
                value,
                ttl_ms,
                generation,
            )
        except RedisError:
            raise CacheBackendError from None
        if type(result) is int and result in (0, 1):
            return result == 1
        raise CacheBackendError
