"""Prepared HTTP auth preserves revoke/expiry and closes unavailable generations."""

from __future__ import annotations

import asyncio
import base64
import logging
import os
from contextlib import AsyncExitStack, asynccontextmanager
from datetime import timedelta
from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from unittest.mock import patch
from uuid import uuid4

import httpx
import pytest

from mp_crm.bootstrap import create_app
from mp_crm.cache.redis_backend import RedisCacheBackend
from mp_crm.core.auth.i_session_repository import ISessionRepository
from mp_crm.core.cache.i_backend import CacheBackendError
from mp_crm.core.config import Settings
from mp_crm.core.configuration.backup_archive import encode_archive
from mp_crm.core.configuration.backup_resources import pack_json
from mp_crm.core.configuration.errors import ConfigurationUnavailableError
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.profiling import request_profile
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.orm.auth.prepared_runtime import PreparedAuthRuntime
from mp_crm.orm.auth.session_repository import SessionRepository
from mp_crm.orm.execution.tables import cache_revisions
from mp_crm.security.auth_tokens import token_digest
from mp_crm.security.utc_clock import UtcClock
from tests.prepared_cache_support import capture_request_sql
from tests.test_auth_postgres import (
    COOKIE,
    ORIGIN,
    create_test_user,
    login_client,
)
from tests.test_collaboration_http import KEY, definition
from tests.test_identity_postgres import password_value, run_identity_scenario

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator, Awaitable, Callable, Mapping, Sequence

    from dishka import AsyncContainer

    from mp_crm.core.auth.models import StoredSession
    from mp_crm.orm.cache_revision_observer import RevisionReader
    from mp_crm.orm.execution.cache_revisions import CacheDomain
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
_REDIS_URL = os.environ.get("MP_CRM_TEST_REDIS_URL")
_PROTECTED = "/api/metadata/objects"
_UNAVAILABLE_BOUND_SECONDS = 2


@asynccontextmanager
async def prepared_client(
    h: IdentityHarness,
    *,
    namespace: str | None = None,
    cache_timeout_seconds: float = 1,
    containers: list[AsyncContainer] | None = None,
) -> AsyncGenerator[httpx.AsyncClient]:
    if _REDIS_URL is None:
        pytest.skip("Set MP_CRM_TEST_REDIS_URL to disposable Redis")
    await h.bootstrap()
    await h.install_runtime()
    namespace = namespace or "prepared-auth-lifecycle-" + uuid4().hex
    settings = Settings.model_validate(
        h.settings.model_dump()
        | {
            "cache_redis_url": _REDIS_URL,
            "cache_namespace": namespace,
            "cache_timeout_seconds": cache_timeout_seconds,
        }
    )
    app = create_app(settings)
    keys: set[str] = set()
    original_put = RedisCacheBackend.put
    original_publish = RedisCacheBackend.publish

    async def put(
        backend: RedisCacheBackend, key: str, value: bytes, ttl_ms: int
    ) -> bool:
        if key.startswith(f"mp-crm:{namespace}:"):
            keys.add(key)
        return await original_put(backend, key, value, ttl_ms)

    async def publish(  # noqa: PLR0913 - preserve the existing backend signature
        backend: RedisCacheBackend,
        key: str,
        expected: bytes | None,
        value: bytes,
        dependencies: Sequence[str],
        ttl_ms: int,
    ) -> bool:
        if key.startswith(f"mp-crm:{namespace}:"):
            keys.add(key)
        return await original_publish(
            backend, key, expected, value, dependencies, ttl_ms
        )

    try:
        with (
            capture_request_sql(),
            patch.object(RedisCacheBackend, "put", put),
            patch.object(RedisCacheBackend, "publish", publish),
        ):
            async with (
                app.router.lifespan_context(app),
                httpx.AsyncClient(
                    transport=httpx.ASGITransport(app=app),
                    base_url=ORIGIN,
                    headers={"Origin": ORIGIN},
                    trust_env=False,
                ) as client,
            ):
                if containers is not None:
                    containers.append(
                        cast("AsyncContainer", app.state.dishka_container)
                    )
                yield client
    finally:
        # Remove exact keys written by this fixture, including superseded versions.
        cleanup = RedisCacheBackend(settings)
        try:
            for key in keys:
                await cleanup.invalidate(key)
        finally:
            await cleanup.close()


async def prepared_response(
    client: httpx.AsyncClient, token: str | None = None
) -> httpx.Response:
    headers = {} if token is None else {"Cookie": f"{COOKIE}={token}"}
    with request_profile() as profile:
        response = await client.get(_PROTECTED, headers=headers)
        assert not profile.sql
    return response


async def assert_prepared_response(
    client: httpx.AsyncClient,
    expected: HTTPStatus,
    *,
    token: str | None = None,
) -> None:
    response = await prepared_response(client, token)
    assert response.status_code == expected, response.text


async def stored_session(h: IdentityHarness, token: str) -> StoredSession:
    accounts = await h.container.get(IAccountRepository)
    sessions = await h.container.get(ISessionRepository)
    uow = await h.container.get(IUnitOfWork)

    async def read() -> StoredSession:
        await accounts.lock_administration()
        value = await sessions.get_by_token(token_digest(token), lock=False)
        assert value is not None
        return value

    return await uow.execute(read, read=True)


@pytest.mark.parametrize("recover", [True, False], ids=["transient", "persistent"])
def test_prepared_auth_startup_requires_a_fresh_revision_after_timeout(
    *, recover: bool
) -> None:
    configure = PreparedAuthRuntime.configure_revision_reader

    async def scenario(harness: IdentityHarness) -> None:
        sampled_timeout = asyncio.Event()
        logger = logging.getLogger("mp_crm.orm.cache_revision_observer")

        class SampleTimeoutHandler(logging.Handler):
            def emit(self, record: logging.LogRecord) -> None:
                if record.exc_info and isinstance(record.exc_info[1], TimeoutError):
                    sampled_timeout.set()

        handler = SampleTimeoutHandler()
        logger.addHandler(handler)
        try:
            async with AsyncExitStack() as locks:

                async def await_sample_timeout() -> None:
                    if sampled_timeout.is_set():
                        return
                    connection = await locks.enter_async_context(
                        harness.database.engine.begin()
                    )
                    await connection.exec_driver_sql(
                        f"LOCK TABLE {cache_revisions.fullname} "
                        "IN ACCESS EXCLUSIVE MODE"
                    )
                    await asyncio.wait_for(sampled_timeout.wait(), timeout=6)
                    if recover:
                        await locks.aclose()

                def configure_with_delay(
                    runtime: PreparedAuthRuntime,
                    reader: RevisionReader,
                    *,
                    observe_commit: Callable[[], Awaitable[None]] | None = None,
                ) -> None:
                    async def delayed_read() -> Mapping[CacheDomain, int]:
                        await await_sample_timeout()
                        return await reader()

                    configure(runtime, delayed_read, observe_commit=observe_commit)

                with patch.object(
                    PreparedAuthRuntime,
                    "configure_revision_reader",
                    configure_with_delay,
                ):
                    if recover:
                        async with prepared_client(harness) as client:
                            await login_client(client)
                    else:
                        with pytest.raises(ConfigurationUnavailableError):
                            async with prepared_client(harness):
                                pass
                    assert sampled_timeout.is_set()
        finally:
            logger.removeHandler(handler)

    run_identity_scenario(scenario)


def test_rotation_logout_reject_old_prepared_tokens_without_source_reads() -> None:
    async def scenario(h: IdentityHarness) -> None:
        async with prepared_client(h) as client:
            csrf, _ = await login_client(client)
            old = client.cookies.get(COOKIE)
            assert old is not None
            await assert_prepared_response(client, HTTPStatus.OK)
            before = await stored_session(h, old)
            rotated = await client.post(
                "/api/auth/rotate", headers={"X-CSRF-Token": csrf}
            )
            assert rotated.status_code == HTTPStatus.OK, rotated.text
            current = client.cookies.get(COOKIE)
            assert current is not None
            assert current != old
            assert (await stored_session(h, current)).absolute_expires_at == (
                before.absolute_expires_at
            )
            await assert_prepared_response(client, HTTPStatus.UNAUTHORIZED, token=old)
            await assert_prepared_response(client, HTTPStatus.OK)
            rejected = await client.post(
                "/api/auth/logout", headers={"X-CSRF-Token": csrf}
            )
            assert rejected.status_code == HTTPStatus.FORBIDDEN
            logout = await client.post(
                "/api/auth/logout",
                headers={"X-CSRF-Token": rotated.json()["csrfToken"]},
            )
            assert logout.status_code == HTTPStatus.NO_CONTENT, logout.text
            await assert_prepared_response(
                client, HTTPStatus.UNAUTHORIZED, token=current
            )

    run_identity_scenario(scenario, timeout=60)


def test_block_unblock_and_password_reset_never_restore_old_prepared_session() -> None:
    async def scenario(h: IdentityHarness) -> None:
        async with prepared_client(h) as client:
            csrf, _ = await login_client(client)
            user = await create_test_user(client, csrf)
            await login_client(client, "member@example.com")
            member = client.cookies.get(COOKIE)
            assert member is not None
            await assert_prepared_response(client, HTTPStatus.OK)
            csrf, _ = await login_client(client)
            path = f"/api/iam/users/{user.id}"
            blocked = await client.put(
                path + "/blocked",
                headers={"X-CSRF-Token": csrf},
                json={"expectedVersion": user.version, "blocked": True},
            )
            assert blocked.status_code == HTTPStatus.OK, blocked.text
            await assert_prepared_response(
                client, HTTPStatus.UNAUTHORIZED, token=member
            )
            unblocked = await client.put(
                path + "/blocked",
                headers={"X-CSRF-Token": csrf},
                json={"expectedVersion": blocked.json()["version"], "blocked": False},
            )
            assert unblocked.status_code == HTTPStatus.OK, unblocked.text
            await assert_prepared_response(
                client, HTTPStatus.UNAUTHORIZED, token=member
            )
            await login_client(client, "member@example.com")
            replacement = client.cookies.get(COOKIE)
            assert replacement is not None
            csrf, _ = await login_client(client)
            reset = await client.post(
                path + "/password-reset",
                headers={"X-CSRF-Token": csrf},
                json={"expectedVersion": unblocked.json()["version"]},
            )
            assert reset.status_code == HTTPStatus.CREATED, reset.text
            accepted = await client.post(
                "/api/auth/password-resets/accept",
                json={
                    "token": reset.json()["url"].split("#token=", 1)[1],
                    "password": password_value() + " updated",
                    "passwordConfirmation": password_value() + " updated",
                    "username": "Prepared.Member",
                },
            )
            assert accepted.status_code == HTTPStatus.NO_CONTENT, accepted.text
            await assert_prepared_response(
                client, HTTPStatus.UNAUTHORIZED, token=replacement
            )

    run_identity_scenario(scenario, timeout=60)


@pytest.mark.parametrize("offset_us", [-1, 0, 1])
@pytest.mark.parametrize("remember", [False, True])
def test_prepared_expiry_uses_exact_clock_boundary(
    offset_us: int, *, remember: bool
) -> None:
    async def scenario(h: IdentityHarness) -> None:
        async with prepared_client(h) as client:
            login = await client.post(
                "/api/auth/login",
                json={
                    "email": "admin@example.com",
                    "password": password_value(),
                    "rememberMe": remember,
                },
            )
            assert login.status_code == HTTPStatus.OK, login.text
            token = client.cookies.get(COOKIE)
            assert token is not None
            value = await stored_session(h, token)
            if remember:
                assert value.idle_expires_at == value.absolute_expires_at
            now = value.idle_expires_at + timedelta(microseconds=offset_us)
            with patch.object(UtcClock, "now", return_value=now):
                await assert_prepared_response(
                    client, HTTPStatus.OK if offset_us < 0 else HTTPStatus.UNAUTHORIZED
                )

    run_identity_scenario(scenario, timeout=60)


def test_backend_outage_fails_closed_without_auth_sql_then_recovers() -> None:
    async def scenario(h: IdentityHarness) -> None:
        async with prepared_client(h, cache_timeout_seconds=0.1) as client:
            await login_client(client)
            await assert_prepared_response(client, HTTPStatus.OK)

            async def unavailable_get(_self: object, _key: str) -> bytes | None:
                raise CacheBackendError

            # The backend transport is failed, rather than deleting just one
            # pointer that an independent producer could immediately restore.
            with (
                patch(
                    "mp_crm.cache.redis_backend.RedisCacheBackend.get", unavailable_get
                ),
                patch.object(
                    SessionRepository,
                    "get_authentication_state_by_token",
                    side_effect=AssertionError("reader attempted auth SQL fallback"),
                ),
            ):
                started = asyncio.get_running_loop().time()
                await assert_prepared_response(client, HTTPStatus.SERVICE_UNAVAILABLE)
                assert (
                    asyncio.get_running_loop().time() - started
                    < _UNAVAILABLE_BOUND_SECONDS
                )
            async with asyncio.timeout(5):
                while True:
                    recovered = await prepared_response(client)
                    if recovered.status_code == HTTPStatus.OK:
                        break
                    assert recovered.status_code == HTTPStatus.SERVICE_UNAVAILABLE, (
                        recovered.text
                    )
                    await asyncio.sleep(0.025)

    run_identity_scenario(scenario, timeout=60)


def test_backup_preview_with_prepared_auth() -> None:
    async def scenario(h: IdentityHarness) -> None:
        async with prepared_client(h) as client:
            csrf, _ = await login_client(client)
            headers = {"X-CSRF-Token": csrf}
            section = f"entity:{KEY}"
            path = "/api/admin/backup"

            before = await client.get(path + "/catalogue", headers=headers)
            assert before.status_code == HTTPStatus.OK, before.text
            assert section not in before.json()

            archive = encode_archive({section: pack_json(definition())})

            result = await client.post(
                path + "/preview",
                headers=headers,
                json={
                    "archive": base64.b64encode(archive).decode(),
                    "selection": [section],
                },
            )
            assert result.status_code == HTTPStatus.OK, result.text
            assert result.json()["issues"] == []

            after = await client.get(path + "/catalogue", headers=headers)
            assert after.status_code == HTTPStatus.OK, after.text
            assert section not in after.json()

    run_identity_scenario(scenario, timeout=60)
