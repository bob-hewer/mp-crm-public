"""Optional shared cache composition; no application consumer is switched here."""

from collections.abc import AsyncGenerator

from dishka import Provider, Scope

from mp_crm.cache.redis_backend import RedisCacheBackend
from mp_crm.core.cache import SharedCache
from mp_crm.core.cache.i_backend import DisabledCacheBackend, ICacheBackend
from mp_crm.core.config import Settings


async def cache_backend(settings: Settings) -> AsyncGenerator[ICacheBackend]:
    if not settings.cache_redis_url.get_secret_value():
        yield DisabledCacheBackend()
        return
    backend = RedisCacheBackend(settings)
    try:
        yield backend
    finally:
        await backend.close()


def shared_cache(backend: ICacheBackend, settings: Settings) -> SharedCache:
    return SharedCache(
        backend, settings.cache_namespace, settings.cache_timeout_seconds
    )


def create_cache_provider() -> Provider:
    provider = Provider(scope=Scope.APP)
    provider.provide(cache_backend, provides=ICacheBackend)
    provider.provide(shared_cache, provides=SharedCache)
    return provider
