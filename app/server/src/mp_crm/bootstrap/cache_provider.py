"""Optional shared cache composition; no application consumer is switched here."""

from collections.abc import AsyncGenerator

from dishka import Provider, Scope

from mp_crm.bootstrap.deployment_lifecycle import managed_deployment
from mp_crm.bootstrap.deployment_redis import CacheNamespace, installed_redis_namespace
from mp_crm.cache.redis_backend import RedisCacheBackend
from mp_crm.core.cache import SharedCache
from mp_crm.core.cache.i_backend import DisabledCacheBackend, ICacheBackend
from mp_crm.core.config import Settings
from mp_crm.orm.database import Database


async def cache_backend(settings: Settings) -> AsyncGenerator[ICacheBackend]:
    if not settings.cache_redis_url.get_secret_value():
        yield DisabledCacheBackend()
        return
    backend = RedisCacheBackend(settings)
    try:
        yield backend
    finally:
        await backend.close()


async def cache_namespace(settings: Settings, database: Database) -> CacheNamespace:
    if managed_deployment() and settings.cache_redis_url.get_secret_value():
        async with database.engine.connect() as connection:
            return CacheNamespace(
                await installed_redis_namespace(
                    connection, settings, verify_reservation=True
                )
            )
    return CacheNamespace(settings.cache_namespace or "default")


def shared_cache(
    backend: ICacheBackend, settings: Settings, namespace: CacheNamespace
) -> SharedCache:
    return SharedCache(backend, namespace, settings.cache_timeout_seconds)


def create_cache_provider() -> Provider:
    provider = Provider(scope=Scope.APP)
    provider.provide(cache_backend, provides=ICacheBackend)
    provider.provide(cache_namespace)
    provider.provide(shared_cache, provides=SharedCache)
    return provider
