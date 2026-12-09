"""Deployment Redis selection and cleanup against disposable Redis and PostgreSQL."""

from __future__ import annotations

import asyncio
import os
import re
from typing import TYPE_CHECKING
from urllib.parse import urlsplit
from uuid import uuid4

import pytest
from pydantic import SecretStr
from redis.asyncio import ConnectionPool, Redis
from sqlalchemy import text
from sqlalchemy.schema import CreateSchema

from mp_crm.bootstrap import deployment_redis as deployment
from mp_crm.bootstrap.container import create_container
from mp_crm.cache.redis_backend import connection_options
from mp_crm.core.cache import CacheKey, SharedCache
from mp_crm.core.config import Settings
from mp_crm.core.identity.errors import IdentitySchemaError
from tests.identity_database import owned_database

if TYPE_CHECKING:
    from collections.abc import Sequence
    from pathlib import Path

    from sqlalchemy.ext.asyncio import AsyncEngine


def _url(variable: str) -> str:
    if url := os.environ.get(variable):
        return url
    pytest.skip(f"Set {variable} to the disposable test service")


def _settings(database_url: str, root: Path, url: str, namespace: str = "") -> Settings:
    return Settings(
        database_url=SecretStr(database_url),
        configuration_source_root=root,
        file_storage_root=root,
        cache_redis_url=SecretStr(url),
        cache_namespace=namespace,
    )


def _redis(url: str) -> Redis:
    return Redis.from_pool(ConnectionPool(**connection_options(url)))


async def _keys(client: Redis, pattern: str) -> list[bytes | str]:
    # The fixture Redis is disposable. Application cleanup uses cursor scans.
    return await client.keys(pattern)  # pyright: ignore[reportUnknownMemberType]


async def _verify_runtime_invalidation(
    engine: AsyncEngine,
    settings: Settings,
    namespace: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    key = CacheKey("deployment-test", "record", "1")
    # An empty volatile cache can lose all reservations during restart.
    async with _redis(_url("MP_CRM_TEST_REDIS_URL")) as client:
        await client.delete(f"mp-crm-namespace-owner:v1:{namespace}")
    with monkeypatch.context() as environment:
        environment.setenv("MP_CRM_SINGLE_DATABASE_OWNER", "1")
        container = create_container(settings)
        try:
            cache = await container.get(SharedCache)
            assert await cache.put(key, b"value", ttl_seconds=60)
        finally:
            await container.close()
    async with _redis(_url("MP_CRM_TEST_REDIS_URL")) as client:
        assert await client.get(f"mp-crm-namespace-owner:v1:{namespace}") is not None
        assert await client.get(key.storage_key(namespace)) == b"value"
        async with engine.begin() as connection:
            await deployment.reconcile_deployment_redis(
                connection, settings, invalidate_current=True
            )
            assert (
                await deployment.installed_redis_namespace(connection, settings)
                == namespace
            )
        assert await client.get(key.storage_key(namespace)) is None


@pytest.mark.integration
def test_redis_deployment_allocates_a_stable_namespace_and_rejects_another_owner(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from sqlalchemy.ext.asyncio import create_async_engine  # noqa: PLC0415

    async def scenario(first_url: str, second_url: str) -> None:
        first = create_async_engine(first_url)
        second = create_async_engine(second_url)
        owner = uuid4()
        occupied_key = f"mp-crm:{owner.hex[:10]}:already-in-use"
        try:
            settings = _settings(
                first_url, tmp_path / "first", _url("MP_CRM_TEST_REDIS_URL")
            )
            async with _redis(_url("MP_CRM_TEST_REDIS_URL")) as client:
                await client.set(occupied_key, b"other-installation", ex=60)
            async with first.begin() as connection:
                await connection.execute(CreateSchema("mp_crm_deployment"))
                assert await deployment.redis_transition_required(connection, settings)
                with monkeypatch.context() as random:
                    random.setattr(deployment, "uuid4", lambda: owner)
                    await deployment.prepare_deployment_redis(connection, settings)
            async with first.begin() as connection:
                await deployment.reconcile_deployment_redis(connection, settings)
                allocated = await deployment.installed_redis_namespace(
                    connection, settings
                )
            assert re.fullmatch(r"[0-9a-f]{10}", allocated)
            assert allocated != owner.hex[:10]
            async with first.begin() as connection:
                assert not await deployment.redis_transition_required(
                    connection, settings
                )
                assert (
                    await deployment.installed_redis_namespace(connection, settings)
                    == allocated
                )

            async with _redis(_url("MP_CRM_TEST_REDIS_URL")) as client:
                assert await client.get(occupied_key) == b"other-installation"
            await _verify_runtime_invalidation(first, settings, allocated, monkeypatch)

            settings = _settings(
                second_url,
                tmp_path / "second",
                _url("MP_CRM_TEST_REDIS_URL"),
                allocated,
            )
            async with second.begin() as connection:
                await connection.execute(CreateSchema("mp_crm_deployment"))
                await deployment.prepare_deployment_redis(connection, settings)
            with pytest.raises(
                IdentitySchemaError, match="belongs to another installation"
            ):
                async with second.begin() as connection:
                    await deployment.reconcile_deployment_redis(connection, settings)
        finally:
            async with _redis(_url("MP_CRM_TEST_REDIS_URL")) as client:
                await client.delete(occupied_key)
            await first.dispose()
            await second.dispose()

    raw_url = _url("MP_CRM_TEST_DATABASE_URL")
    with owned_database(raw_url) as first, owned_database(raw_url) as second:
        asyncio.run(scenario(first, second))


@pytest.mark.integration
def test_redis_cleanup_resumes_against_the_old_database_after_interruption(  # noqa: PLR0915 - full cleanup lifecycle with failure injection
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from sqlalchemy.ext.asyncio import create_async_engine  # noqa: PLC0415

    async def scenario(database_url: str) -> None:  # noqa: PLR0915 - full cleanup lifecycle
        old_url = urlsplit(_url("MP_CRM_TEST_REDIS_URL"))._replace(path="/6").geturl()
        new_url = urlsplit(old_url)._replace(path="/7").geturl()
        old_namespace = "old-" + uuid4().hex
        new_namespace = "new-" + uuid4().hex
        old_prefix = f"mp-crm:{old_namespace}:"
        old_settings = _settings(database_url, tmp_path, old_url, old_namespace)
        new_settings = _settings(database_url, tmp_path, new_url, new_namespace)
        engine = create_async_engine(database_url)
        async with _redis(old_url) as old, _redis(new_url) as new:
            try:
                async with engine.begin() as connection:
                    await connection.execute(CreateSchema("mp_crm_deployment"))
                    await deployment.prepare_deployment_redis(connection, old_settings)
                async with engine.begin() as connection:
                    await deployment.reconcile_deployment_redis(
                        connection, old_settings
                    )
                persistent = old_prefix + "publication-fence"
                expiring = old_prefix + "temporary"
                similar = f"mp-crm:{old_namespace}-other:unrelated"
                unrelated = f"other:{old_namespace}"
                peer = f"mp-crm:{new_namespace}:peer-on-old-endpoint"
                await old.mset(
                    {
                        persistent: b"fence",
                        similar: b"similar",
                        unrelated: b"other",
                        peer: b"peer",
                    }
                )
                await old.set(expiring, b"ttl", ex=60)
                async with old.pipeline() as keys:
                    for index in range(600):
                        keys.set(f"{old_prefix}{index}", b"value")
                    await keys.execute()
                async with engine.begin() as connection:
                    assert await deployment.redis_transition_required(
                        connection, new_settings
                    )
                    await deployment.prepare_deployment_redis(connection, new_settings)

                # Interrupt the real deletion boundary after a successful batch.
                unlink = deployment._unlink_owned  # pyright: ignore[reportPrivateUsage]  # noqa: SLF001

                async def interrupted(
                    client: Redis, namespace: str, marker: bytes, keys: Sequence[bytes]
                ) -> None:
                    await unlink(client, namespace, marker, keys)
                    message = "cleanup interrupted"
                    raise RuntimeError(message)

                with monkeypatch.context() as patch:
                    patch.setattr(deployment, "_unlink_owned", interrupted)
                    with pytest.raises(RuntimeError, match="cleanup interrupted"):
                        async with engine.begin() as connection:
                            await deployment.reconcile_deployment_redis(
                                connection, new_settings
                            )

                new_key = f"mp-crm:{new_namespace}:new-only"
                await new.set(new_key, b"new")
                async with engine.begin() as connection:
                    assert await deployment.redis_transition_required(
                        connection, new_settings
                    )
                    await deployment.reconcile_deployment_redis(
                        connection, new_settings
                    )
                    assert (
                        await deployment.installed_redis_namespace(
                            connection, new_settings
                        )
                        == new_namespace
                    )
                    assert not await deployment.redis_transition_required(
                        connection, new_settings
                    )
                    encrypted = await connection.scalar(
                        text("SELECT active_url FROM mp_crm_deployment.redis_instance")
                    )
                    assert isinstance(encrypted, bytes)
                    assert new_url.encode() not in encrypted
                assert not await _keys(old, old_prefix + "*")
                assert await old.mget(similar, unrelated, peer) == [
                    b"similar",
                    b"other",
                    b"peer",
                ]
                assert await new.get(new_key) == b"new"
            finally:
                await old.delete(f"mp-crm-namespace-owner:v1:{old_namespace}")
                await new.delete(f"mp-crm-namespace-owner:v1:{new_namespace}")
                for client, prefix in (
                    (old, old_namespace),
                    (old, new_namespace),
                    (new, new_namespace),
                ):
                    keys = await _keys(client, f"mp-crm:{prefix}*")
                    if keys:
                        await client.unlink(*keys)
                await old.delete(f"other:{old_namespace}")
                await engine.dispose()

    with owned_database(_url("MP_CRM_TEST_DATABASE_URL")) as url:
        asyncio.run(scenario(url))


@pytest.mark.integration
def test_unattributed_external_legacy_prefix_is_preserved() -> None:
    async def scenario() -> None:
        url = _url("MP_CRM_TEST_REDIS_URL")
        namespace = f"legacy-{uuid4().hex}"
        key = f"mp-crm:{namespace}:persistent"
        async with _redis(url) as cache:
            try:
                await cache.set(key, b"legacy")
                with pytest.raises(
                    IdentitySchemaError, match="cannot establish exclusive ownership"
                ):
                    await deployment.clear_legacy_redis(url, namespace, bundled=False)
                assert await cache.get(key) == b"legacy"
                await deployment.clear_legacy_redis(url, namespace, bundled=True)
                assert await cache.get(key) is None
            finally:
                await cache.delete(key)

    asyncio.run(scenario())
