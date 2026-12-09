"""Deployment Redis selection and cleanup against disposable Redis and PostgreSQL."""

from __future__ import annotations

import asyncio
import os
import re
from contextlib import asynccontextmanager
from typing import TYPE_CHECKING, cast
from urllib.parse import quote, urlsplit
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
    from collections.abc import AsyncGenerator, Awaitable, Sequence
    from pathlib import Path
    from typing import Protocol

    from sqlalchemy.ext.asyncio import AsyncEngine

    class _RedisCommands(Protocol):
        def execute_command(self, *args: str) -> Awaitable[object]: ...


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
    marker_key = f"mp-crm-namespace-owner:v1:{namespace}"
    async with _redis(_url("MP_CRM_TEST_REDIS_URL")) as client:
        # An allkeys eviction policy can evict the marker before the cache data.
        await client.set(key.storage_key(namespace), b"still cached", ex=60)
        await client.delete(marker_key)
    with monkeypatch.context() as environment:
        environment.setenv("MP_CRM_SINGLE_DATABASE_OWNER", "1")
        container = create_container(settings)
        try:
            cache = await container.get(SharedCache)
            assert await cache.put(key, b"value", ttl_seconds=60)
        finally:
            await container.close()
    async with _redis(_url("MP_CRM_TEST_REDIS_URL")) as client:
        assert await client.get(marker_key) is not None
        assert await client.get(key.storage_key(namespace)) == b"value"
        foreign_marker = f"{uuid4().hex}:{uuid4().hex}"
        await client.set(marker_key, foreign_marker)
        with pytest.raises(
            IdentitySchemaError, match="belongs to another installation"
        ):
            async with engine.begin() as connection:
                await deployment.verify_deployment_redis(connection, settings)
        assert await client.get(marker_key) == foreign_marker.encode()
        assert await client.get(key.storage_key(namespace)) == b"value"
        await client.delete(marker_key)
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
@pytest.mark.parametrize("replace_target", [False, True])
def test_redis_cleanup_resumes_against_the_old_database_after_interruption(  # noqa: PLR0915 - full cleanup lifecycle with failure injection
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, *, replace_target: bool
) -> None:
    from sqlalchemy.ext.asyncio import create_async_engine  # noqa: PLC0415

    async def scenario(database_url: str) -> None:  # noqa: PLR0915 - full cleanup lifecycle
        old_url = urlsplit(_url("MP_CRM_TEST_REDIS_URL"))._replace(path="/6").geturl()
        new_url = urlsplit(old_url)._replace(path="/7").geturl()
        old_namespace = "old-" + uuid4().hex
        new_namespace = "new-" + uuid4().hex
        retry_namespace = "retry-" + uuid4().hex if replace_target else new_namespace
        old_prefix = f"mp-crm:{old_namespace}:"
        old_settings = _settings(database_url, tmp_path, old_url, old_namespace)
        new_settings = _settings(database_url, tmp_path, new_url, new_namespace)
        retry_settings = _settings(database_url, tmp_path, new_url, retry_namespace)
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
                # This reservation is still provisional and can expire if the
                # operator chooses a different namespace on the retry.
                assert await new.ttl(f"mp-crm-namespace-owner:v1:{new_namespace}") > 0
                await old.delete(f"mp-crm-namespace-owner:v1:{old_namespace}")
                async with engine.begin() as connection:
                    assert await deployment.redis_transition_required(
                        connection, retry_settings
                    )
                    await deployment.prepare_deployment_redis(
                        connection, retry_settings
                    )
                async with engine.begin() as connection:
                    await deployment.reconcile_deployment_redis(
                        connection, retry_settings, invalidate_current=True
                    )
                    assert (
                        await deployment.installed_redis_namespace(
                            connection, retry_settings
                        )
                        == retry_namespace
                    )
                    assert not await deployment.redis_transition_required(
                        connection, retry_settings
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
                async with engine.connect() as connection:
                    await deployment.verify_deployment_redis(connection, retry_settings)
                assert (
                    await new.ttl(f"mp-crm-namespace-owner:v1:{retry_namespace}") == -1
                )
                if replace_target:
                    assert (
                        await new.ttl(f"mp-crm-namespace-owner:v1:{new_namespace}") > 0
                    )
            finally:
                await old.delete(f"mp-crm-namespace-owner:v1:{old_namespace}")
                await new.delete(
                    f"mp-crm-namespace-owner:v1:{new_namespace}",
                    f"mp-crm-namespace-owner:v1:{retry_namespace}",
                )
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
@pytest.mark.parametrize("cancel", [False, True])
def test_redis_target_with_invalid_credentials_can_be_corrected_or_canceled(
    tmp_path: Path, *, cancel: bool
) -> None:
    from sqlalchemy.ext.asyncio import create_async_engine  # noqa: PLC0415

    async def scenario(database_url: str) -> None:
        endpoint = urlsplit(_url("MP_CRM_TEST_REDIS_URL"))
        attempted_endpoint = endpoint._replace(path="/9")
        wrong_url = attempted_endpoint._replace(
            netloc=f"unconfigured-{uuid4().hex}:wrong@{endpoint.netloc.split('@')[-1]}"
        ).geturl()
        namespace = f"retry-{uuid4().hex}"
        old = _settings(database_url, tmp_path, endpoint.geturl(), namespace)
        wrong = _settings(database_url, tmp_path, wrong_url, namespace)
        corrected = _settings(
            database_url, tmp_path, attempted_endpoint.geturl(), namespace
        )
        desired = old if cancel else corrected
        engine = create_async_engine(database_url)
        key = f"mp-crm:{namespace}:persistent"
        marker_key = f"mp-crm-namespace-owner:v1:{namespace}"
        async with (
            _redis(endpoint.geturl()) as cache,
            _redis(corrected.cache_redis_url.get_secret_value()) as target,
        ):
            try:
                async with engine.begin() as connection:
                    await connection.execute(CreateSchema("mp_crm_deployment"))
                    await deployment.prepare_deployment_redis(connection, old)
                async with engine.begin() as connection:
                    await deployment.reconcile_deployment_redis(connection, old)
                async with engine.connect() as connection:
                    await deployment.verify_deployment_redis(connection, old)
                await cache.set(key, b"cached")

                async with engine.begin() as connection:
                    await deployment.prepare_deployment_redis(connection, wrong)
                with pytest.raises(
                    IdentitySchemaError, match="prefix reservation or cleanup"
                ):
                    async with engine.begin() as connection:
                        await deployment.reconcile_deployment_redis(connection, wrong)
                assert await cache.get(key) == b"cached"
                if cancel:
                    await cache.delete(marker_key)

                async with engine.begin() as connection:
                    assert await deployment.redis_transition_required(
                        connection, desired
                    )
                    await deployment.prepare_deployment_redis(connection, desired)
                async with engine.begin() as connection:
                    await deployment.reconcile_deployment_redis(connection, desired)
                    assert (
                        await deployment.installed_redis_namespace(connection, desired)
                        == namespace
                    )
                    assert not await deployment.redis_transition_required(
                        connection, desired
                    )
                assert await cache.get(key) == (b"cached" if cancel else None)
                if cancel:
                    assert await cache.get(marker_key) is not None
            finally:
                await cache.delete(key, marker_key)
                await target.delete(marker_key)
                await engine.dispose()

    with owned_database(_url("MP_CRM_TEST_DATABASE_URL")) as url:
        asyncio.run(scenario(url))


@pytest.mark.integration
@pytest.mark.parametrize("evicted", [False, True])
def test_redis_version_invalidation_uses_new_credentials_for_the_same_prefix(
    tmp_path: Path, *, evicted: bool
) -> None:
    from sqlalchemy.ext.asyncio import create_async_engine  # noqa: PLC0415

    async def scenario(database_url: str) -> None:
        endpoint = urlsplit(_url("MP_CRM_TEST_REDIS_URL"))
        username = f"deployment-test-{uuid4().hex}"
        password = uuid4().hex
        address = endpoint.netloc.split("@")[-1]
        authenticated_url = endpoint._replace(
            netloc=f"{username}:{quote(password, safe='')}@{address}"
        ).geturl()
        namespace = f"credentials-{uuid4().hex}"
        old = _settings(database_url, tmp_path, endpoint.geturl(), namespace)
        new = _settings(database_url, tmp_path, authenticated_url, namespace)
        engine = create_async_engine(database_url)
        persistent = f"mp-crm:{namespace}:persistent"
        expiring = f"mp-crm:{namespace}:expiring"
        similar = f"mp-crm:{namespace}-other:unrelated"
        marker_key = f"mp-crm-namespace-owner:v1:{namespace}"
        async with _redis(endpoint.geturl()) as cache:
            admin = cast("_RedisCommands", cache)
            try:
                await admin.execute_command(
                    "ACL SETUSER", username, "on", f">{password}", "+@all", "~*"
                )
                async with engine.begin() as connection:
                    await connection.execute(CreateSchema("mp_crm_deployment"))
                    await deployment.prepare_deployment_redis(connection, old)
                async with engine.begin() as connection:
                    await deployment.reconcile_deployment_redis(connection, old)
                async with engine.connect() as connection:
                    await deployment.verify_deployment_redis(connection, old)
                await cache.mset({persistent: b"fence", similar: b"other"})
                await cache.set(expiring, b"ttl", ex=60)
                if evicted:
                    await cache.delete(marker_key)
                async with engine.begin() as connection:
                    await deployment.prepare_deployment_redis(connection, new)
                async with engine.begin() as connection:
                    await deployment.reconcile_deployment_redis(
                        connection, new, invalidate_current=True
                    )
                assert await cache.mget(persistent, expiring, similar) == [
                    None,
                    None,
                    b"other",
                ]
            finally:
                await cache.delete(persistent, expiring, similar, marker_key)
                await admin.execute_command("ACL DELUSER", username)
                await engine.dispose()

    with owned_database(_url("MP_CRM_TEST_DATABASE_URL")) as url:
        asyncio.run(scenario(url))


@pytest.mark.integration
@pytest.mark.parametrize("invalidate_current", [False, True])
def test_redis_tls_switch_reuses_confirmed_namespace(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, *, invalidate_current: bool
) -> None:
    from sqlalchemy.ext.asyncio import create_async_engine  # noqa: PLC0415

    async def scenario(database_url: str) -> None:
        plain_url = _url("MP_CRM_TEST_REDIS_URL")
        tls_url = urlsplit(plain_url)._replace(scheme="rediss").geturl()
        namespace = f"tls-{uuid4().hex}"
        old = _settings(database_url, tmp_path, plain_url, namespace)
        new = _settings(database_url, tmp_path, tls_url, namespace)
        engine = create_async_engine(database_url)
        key = f"mp-crm:{namespace}:persistent"
        neighbor = f"mp-crm:{namespace}-other:unrelated"
        marker_key = f"mp-crm-namespace-owner:v1:{namespace}"

        @asynccontextmanager
        async def tls_only(url: str) -> AsyncGenerator[Redis]:
            # Model the transport change on the shared plaintext CI fixture.
            assert url == tls_url
            async with _redis(plain_url) as client:
                yield client

        async with _redis(plain_url) as cache:
            try:
                async with engine.begin() as connection:
                    await connection.execute(CreateSchema("mp_crm_deployment"))
                    await deployment.prepare_deployment_redis(connection, old)
                async with engine.begin() as connection:
                    await deployment.reconcile_deployment_redis(connection, old)
                async with engine.connect() as connection:
                    await deployment.verify_deployment_redis(connection, old)
                marker = await cache.get(marker_key)
                assert marker is not None
                await cache.mset({key: b"cached", neighbor: b"other"})

                monkeypatch.setattr(deployment, "_client", tls_only)
                async with engine.begin() as connection:
                    await deployment.prepare_deployment_redis(connection, new)
                async with engine.begin() as connection:
                    await deployment.reconcile_deployment_redis(
                        connection, new, invalidate_current=invalidate_current
                    )
                    assert not await deployment.redis_transition_required(
                        connection, new
                    )
                assert await cache.get(marker_key) == marker
                expected_cache = None if invalidate_current else b"cached"
                assert await cache.get(key) == expected_cache
                assert await cache.get(neighbor) == b"other"
            finally:
                await cache.delete(key, neighbor, marker_key)
                await engine.dispose()

    with owned_database(_url("MP_CRM_TEST_DATABASE_URL")) as url:
        asyncio.run(scenario(url))


@pytest.mark.integration
def test_redis_concurrent_confirmation_accepts_the_same_marker(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from sqlalchemy.ext.asyncio import create_async_engine  # noqa: PLC0415

    async def scenario(database_url: str) -> None:
        url = _url("MP_CRM_TEST_REDIS_URL")
        namespace = f"concurrent-{uuid4().hex}"
        settings = _settings(database_url, tmp_path, url, namespace)
        engine = create_async_engine(database_url)
        key = f"mp-crm-namespace-owner:v1:{namespace}"
        both_read_pending = asyncio.Barrier(2)
        evaluate = Redis.eval

        async def concurrent_eval(
            client: Redis, script: str, numkeys: int, *keys_and_args: str | bytes
        ) -> object:
            await both_read_pending.wait()
            return await evaluate(client, script, numkeys, *keys_and_args)

        async def confirm() -> None:
            async with engine.connect() as connection:
                await deployment.verify_deployment_redis(connection, settings)

        async with _redis(url) as client:
            try:
                async with engine.begin() as connection:
                    await connection.execute(CreateSchema("mp_crm_deployment"))
                    await deployment.prepare_deployment_redis(connection, settings)
                    await deployment.reconcile_deployment_redis(connection, settings)
                pending = await client.get(key)
                assert isinstance(pending, bytes)
                assert pending.endswith(b":pending")
                confirmed = pending.removesuffix(b":pending")
                with monkeypatch.context() as patch:
                    patch.setattr(Redis, "eval", concurrent_eval)
                    async with asyncio.timeout(5):
                        await asyncio.gather(confirm(), confirm())
                assert await client.get(key) == confirmed
                assert await client.ttl(key) == -1
            finally:
                await client.delete(key)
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
