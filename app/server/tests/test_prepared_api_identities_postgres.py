"""Real PostgreSQL/Redis regressions for heartbeat and ACL publication ordering."""

from __future__ import annotations

import asyncio
import os
from contextlib import asynccontextmanager, nullcontext
from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from unittest.mock import AsyncMock, patch
from uuid import UUID, uuid4

import httpx
import pytest
from redis.asyncio import from_url

from mp_crm.api.integration_schemas import IntegrationGrantResponse
from mp_crm.bootstrap import create_app
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.catalogue import AccessCatalogue
from mp_crm.core.access.errors import AccessSchemaError
from mp_crm.core.auth.errors import AuthenticationRequiredError
from mp_crm.core.auth.login_service import LoginService
from mp_crm.core.auth.policy import AuthenticationPolicy
from mp_crm.core.auth.session_access import SessionAccess
from mp_crm.core.cache.i_backend import CacheBackendError, ICacheBackend
from mp_crm.core.cache.refresh import PreparedRefreshLoop
from mp_crm.core.config import Settings
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.core.identity.virtual_identities import VirtualIdentities
from mp_crm.orm.auth.prepared_runtime import PreparedAuthRuntime
from mp_crm.orm.cache_revision_observer import CacheRevisionObserver
from mp_crm.orm.execution.cache_revisions import read_revisions
from mp_crm.records.metadata_publication import MetadataPublication
from mp_crm.records.registry import Registry
from mp_crm.security.auth_tokens import token_digest
from tests.prepared_cache_support import wait_for_redis_expiry
from tests.test_auth_postgres import ORIGIN, login_client
from tests.test_identity_postgres import password_value, run_identity_scenario
from tests.test_metadata_publication_postgres import setup

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator

    from dishka import AsyncContainer
    from sqlalchemy.ext.asyncio import AsyncEngine

    from mp_crm.core.cache.publication import PublicationStore
    from mp_crm.core.cache.session_auth_snapshot import PreparedSessionAuthentication
    from mp_crm.core.cache.shared import SharedCache
    from mp_crm.orm.execution.cache_revisions import CacheDomain
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
_REDIS_URL = os.environ.get("MP_CRM_TEST_REDIS_URL")


@dataclass(frozen=True)
class _PreparedCase:
    runtime: PreparedAuthRuntime
    observer: CacheRevisionObserver
    admin_id: UUID
    role_id: UUID
    token: str
    publications: PublicationStore


@asynccontextmanager
async def prepared_case(h: IdentityHarness) -> AsyncGenerator[_PreparedCase]:
    admin = await h.bootstrap()
    role = await (await h.container.get(AccessCatalogue)).create(
        admin.id, "Role", {"name": "Integration role"}
    )
    login = await (await h.container.get(LoginService)).login(
        "admin@example.com", password_value(), "prepared-regression"
    )
    backend, cache, store, _ = setup(h)
    registry = Registry()
    metadata = MetadataPublication(registry, h.database.engine, cache, store)
    observer = CacheRevisionObserver(h.database.engine)
    runtime = PreparedAuthRuntime(
        h.database.engine,
        cache,
        store,
        metadata,
        await h.container.get(AuthenticationPolicy),
        await h.container.get(RecordAuthorization),
    )
    runtime.configure_revision_reader(observer.current)

    async def start_without_timer(loop: PreparedRefreshLoop) -> None:
        # Pin pending work until a committed change requests refresh. The source
        # observer remains independent, using real PostgreSQL and Redis.
        await loop.request_refresh()

    try:
        await observer.start()
        metadata.configure_revision_reader(observer.current)
        await metadata.start()
        with patch.object(PreparedRefreshLoop, "start", start_without_timer):
            await runtime.start()
        yield _PreparedCase(runtime, observer, admin.id, role.id, login.token, store)
    finally:
        await runtime.close()
        await observer.close()
        await metadata.close()
        await registry.close()
        await backend.close()


async def ready_session(case: _PreparedCase) -> PreparedSessionAuthentication:
    return await case.runtime.sessions.read(
        token_digest(case.token), now=datetime.now(UTC)
    )


async def wait_past_observer_lease() -> None:
    # The producer may renew or replace its 500 ms lease during a bulk phase.
    # An independent key expires on the same Redis clock even while renewals run.
    assert _REDIS_URL is not None
    clock_key = f"observer-expiry-test:{uuid4().hex}"
    async with from_url(_REDIS_URL) as probe:
        assert await probe.set(clock_key, b"waiting", px=700)
    await wait_for_redis_expiry(_REDIS_URL, clock_key, 700)


@pytest.mark.parametrize(
    "phase", ["renew_payloads", "_rebind_unchanged", "retain_payloads"]
)
def test_observer_lease_survives_slow_bulk_phase(phase: str) -> None:
    async def scenario(h: IdentityHarness) -> None:
        async with prepared_case(h) as case:
            runtime = case.runtime
            before = await ready_session(case)
            entered, release = asyncio.Event(), asyncio.Event()

            async def pause(*_args: object) -> None:
                entered.set()
                await release.wait()

            owner = runtime if phase == "_rebind_unchanged" else runtime.sessions
            with (
                patch.object(runtime, "_payload_renewed", 0),
                patch.object(owner, phase, new=AsyncMock(side_effect=pause)),
            ):
                task = asyncio.create_task(
                    runtime.refresh()
                    if phase == "renew_payloads"
                    else runtime.changed()
                )
                try:
                    async with asyncio.timeout(3):
                        await entered.wait()
                    # The actual Redis observer expires at 500 ms. Simulate a
                    # bulk I/O phase exceeding it while the producer stays alive.
                    await wait_past_observer_lease()
                    assert (await ready_session(case)).session == before.session
                finally:
                    release.set()
                    await task

    run_identity_scenario(scenario, timeout=30)


@pytest.mark.parametrize("phase", ["renew_payloads", "retain_payloads"])
@pytest.mark.parametrize("publish_new_fence", [False, True])
@pytest.mark.parametrize("change", ["block", "password"])
def test_late_bulk_cannot_restore_remote_revoked_generation(
    phase: str, change: str, *, publish_new_fence: bool
) -> None:
    async def scenario(h: IdentityHarness) -> None:
        async with prepared_case(h) as case:
            runtime = case.runtime
            users = await h.container.get(UserAdministration)
            user = await users.create(
                case.admin_id,
                email="revoked@example.com",
                display_name="Revoked reader",
                password=password_value(),
            )
            login = await (await h.container.get(LoginService)).login(
                "revoked@example.com", password_value(), "remote-revoke"
            )
            await runtime.changed()
            access = await h.container.get(SessionAccess)
            access.configure_prepared_reads(
                runtime.sessions, runtime.sessions.prepare_actor
            )
            callback = AsyncMock(return_value=True)
            assert await access.execute_actor(login.token, callback, read=True)
            callback.reset_mock()
            before = dict(await case.observer.current())
            entered, release = asyncio.Event(), asyncio.Event()
            original = getattr(runtime.sessions, phase)

            async def delayed(*args: object) -> None:
                await original(*args)
                entered.set()
                await release.wait()

            with (
                patch.object(runtime, "_payload_renewed", 0),
                (
                    patch.object(runtime, "_fingerprint", None)
                    if phase == "retain_payloads"
                    else nullcontext()
                ),
                patch.object(runtime.sessions, phase, delayed),
            ):
                task = asyncio.create_task(runtime.refresh())
                try:
                    async with asyncio.timeout(3):
                        await entered.wait()
                    if change == "block":
                        await users.set_blocked(
                            case.admin_id, user.id, user.version, blocked=True
                        )
                    else:
                        await users.reset_password(
                            case.admin_id,
                            user.id,
                            user.version,
                            password=password_value() + "new",
                        )
                    async with asyncio.timeout(3):
                        while dict(await case.observer.current()) == before:  # noqa: ASYNC110 - poll independent SQL observer
                            await asyncio.sleep(0.025)
                    current = await case.observer.current()
                    if publish_new_fence:
                        generation = (
                            f"{current['metadata']:020d}{current['identity']:020d}"
                        ).encode("ascii")
                        assert await runtime.sessions.renew_observer(generation)
                    await wait_past_observer_lease()
                    with pytest.raises(AccessSchemaError):
                        await access.execute_actor(login.token, callback, read=True)
                finally:
                    release.set()
                    await task
                with pytest.raises(AccessSchemaError):
                    await access.execute_actor(login.token, callback, read=True)
                callback.assert_not_awaited()
            await runtime.refresh()
            with pytest.raises(AuthenticationRequiredError):
                await access.execute_actor(login.token, callback, read=True)
            assert await access.execute_actor(case.token, callback, read=True)

    run_identity_scenario(scenario, timeout=40)


def test_pending_touch_publishes_only_after_matching_acl_generation_is_ready() -> None:
    async def scenario(h: IdentityHarness) -> None:
        async with prepared_case(h) as case:
            runtime = case.runtime
            before = await ready_session(case)
            touched = replace(
                before.session,
                last_seen_at=before.session.last_seen_at + timedelta(seconds=1),
                idle_expires_at=before.session.idle_expires_at + timedelta(seconds=1),
            )
            runtime.sessions.queue_touch(touched)
            grant = await (await h.container.get(VirtualIdentities)).create(
                case.admin_id, display_name="n8n", role_ids=(case.role_id,)
            )
            assert grant.identity.role_ids == (case.role_id,)
            await runtime.changed()
            after = await ready_session(case)
            assert after.policy_revision != before.policy_revision
            assert after.session.last_seen_at == touched.last_seen_at
            assert (await runtime.sessions.prepare_actor(after)).plans

    run_identity_scenario(scenario, timeout=60)


@pytest.mark.parametrize("phase", ["renew_payloads", "retain_payloads"])
def test_final_confirmation_requires_fresh_source(phase: str) -> None:
    async def scenario(h: IdentityHarness) -> None:
        async with prepared_case(h) as case:
            runtime = case.runtime
            original = getattr(runtime.sessions, phase)
            unavailable = False

            async def revisions() -> dict[CacheDomain, int]:
                if unavailable:
                    message = "Source proof expired"
                    raise AccessSchemaError(message)
                return dict(await case.observer.current())

            async def expire_source(*args: object) -> None:
                nonlocal unavailable
                await original(*args)
                unavailable = True

            runtime.configure_revision_reader(revisions)
            with (
                patch.object(runtime, "_payload_renewed", 0),
                (
                    patch.object(runtime, "_fingerprint", None)
                    if phase == "retain_payloads"
                    else nullcontext()
                ),
                patch.object(runtime.sessions, phase, expire_source),
                pytest.raises(AccessSchemaError, match="Source proof expired"),
            ):
                await runtime.refresh()
            await wait_past_observer_lease()
            with pytest.raises(AccessSchemaError):
                await ready_session(case)
            unavailable = False
            await runtime.refresh()
            assert await ready_session(case)

    run_identity_scenario(scenario, timeout=30)


def test_continuous_touches_do_not_rebuild_acl_or_advance_identity_generation() -> None:
    async def scenario(h: IdentityHarness) -> None:
        async with prepared_case(h) as case:
            runtime = case.runtime
            before = await ready_session(case)
            observed = dict(await case.observer.current())

            async def revisions() -> dict[CacheDomain, int]:
                return observed

            runtime.configure_revision_reader(revisions)
            touched = replace(
                before.session,
                last_seen_at=before.session.last_seen_at + timedelta(seconds=1),
            )
            runtime.sessions.queue_touch(touched)
            await runtime.refresh()
            async with h.database.engine.connect() as connection:
                committed = await read_revisions(connection)
            assert committed["identity"] == observed["identity"]
            with patch.object(
                runtime,
                "_prepare_source",
                side_effect=AssertionError("No global auth scan"),
            ):
                for offset in range(2, 6):
                    runtime.sessions.queue_touch(
                        replace(
                            touched,
                            last_seen_at=touched.last_seen_at
                            + timedelta(seconds=offset),
                        )
                    )
                    await runtime.refresh()
            async with h.database.engine.connect() as connection:
                assert await read_revisions(connection) == committed
            after = await ready_session(case)
            assert after.session.last_seen_at == touched.last_seen_at + timedelta(
                seconds=5
            )
            assert after.policy_revision == before.policy_revision

    run_identity_scenario(scenario, timeout=60)


def test_old_refresh_cannot_satisfy_a_new_committed_change() -> None:
    async def scenario(h: IdentityHarness) -> None:
        async with prepared_case(h) as case:
            runtime = case.runtime
            before = await ready_session(case)
            observed = dict(await case.observer.current())
            frozen = True
            entered, release = asyncio.Event(), asyncio.Event()
            retain = runtime.sessions.retain_payloads
            paused = False

            async def revisions() -> dict[CacheDomain, int]:
                if frozen:
                    return observed
                return dict(await case.observer.current())

            async def gated_retain(
                values: list[tuple[bytes, PreparedSessionAuthentication]],
                leases: dict[bytes, UUID],
            ) -> None:
                nonlocal paused
                if not paused:
                    paused = True
                    entered.set()
                    await release.wait()
                await retain(values, leases)

            runtime.configure_revision_reader(revisions)
            tasks: list[asyncio.Task[None]] = []
            try:
                with patch.object(runtime.sessions, "retain_payloads", gated_retain):
                    tasks.append(asyncio.create_task(runtime.changed()))
                    await entered.wait()
                    await (await h.container.get(VirtualIdentities)).create(
                        case.admin_id,
                        display_name="New generation",
                        role_ids=(case.role_id,),
                    )
                    tasks.append(asyncio.create_task(runtime.changed()))
                    await asyncio.sleep(0)
                    release.set()
                    await asyncio.sleep(0.075)
                    assert all(not task.done() for task in tasks)
                    frozen = False
                    await asyncio.gather(*tasks)
            finally:
                release.set()
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
            assert (await ready_session(case)).policy_revision != before.policy_revision

    run_identity_scenario(scenario, timeout=60)


def test_final_observer_lease_failure_does_not_publish_readiness() -> None:
    async def scenario(h: IdentityHarness) -> None:
        async with prepared_case(h) as case:
            runtime = case.runtime
            before = await ready_session(case)
            await (await h.container.get(VirtualIdentities)).create(
                case.admin_id, display_name="Lease recovery", role_ids=(case.role_id,)
            )
            with patch.object(
                runtime.sessions, "renew_observer", AsyncMock(return_value=False)
            ):
                with pytest.raises(AccessSchemaError, match="observer publication"):
                    await runtime.changed()
                with pytest.raises(AccessSchemaError):
                    await ready_session(case)
            await runtime.changed()
            after = await ready_session(case)
            assert after.policy_revision != before.policy_revision
            assert (await runtime.sessions.prepare_actor(after)).plans

    run_identity_scenario(scenario, timeout=60)


async def assert_key_recovery(
    client: httpx.AsyncClient,
    runtime: PreparedAuthRuntime,
    grant: IntegrationGrantResponse,
    csrf: str,
    backend: ICacheBackend,
) -> None:
    # A genuine post-commit cache outage remains an unknown outcome. Recover
    # by rotating the same identity, preserving its access assignments.
    async def unavailable_put(key: str, value: bytes, ttl_ms: int, /) -> bool:
        del key, value, ttl_ms
        raise CacheBackendError

    with patch.object(backend, "put", unavailable_put):
        lost = await client.post(
            f"/api/iam/integrations/{grant.user.id}/key",
            headers={"X-CSRF-Token": csrf},
        )
        assert lost.status_code == HTTPStatus.SERVICE_UNAVAILABLE, lost.text
    await runtime.changed()
    listed = await client.get("/api/iam/integrations")
    assert listed.status_code == HTTPStatus.OK, listed.text
    assert len(listed.json()) == 1
    assert listed.json()[0]["user"]["id"] == grant.user.id
    assert listed.json()[0]["key"]["prefix"] != grant.token[:15]
    recovered = await client.post(
        f"/api/iam/integrations/{grant.user.id}/key",
        headers={"X-CSRF-Token": csrf},
    )
    assert recovered.status_code == HTTPStatus.OK, recovered.text
    final = IntegrationGrantResponse.model_validate(recovered.json())
    assert final.user.id == grant.user.id
    assert final.role_ids == grant.role_ids
    for key, expected in (
        (grant.token, HTTPStatus.UNAUTHORIZED),
        (final.token, HTTPStatus.OK),
    ):
        response = await client.get(
            "/api/openapi.json", headers={"Authorization": f"Bearer {key}"}
        )
        assert response.status_code == expected, response.text


def test_http_create_rotate_returns_grant_and_bearer_after_publication() -> None:
    if _REDIS_URL is None:
        pytest.skip("Set MP_CRM_TEST_REDIS_URL to disposable Redis")

    async def scenario(h: IdentityHarness) -> None:
        admin = await h.bootstrap()
        role = await (await h.container.get(AccessCatalogue)).create(
            admin.id, "Role", {"name": "n8n access"}
        )
        settings = Settings.model_validate(
            h.settings.model_dump()
            | {
                "cache_redis_url": _REDIS_URL,
                "cache_namespace": "prepared-api-" + uuid4().hex,
                "cache_timeout_seconds": 1,
            }
        )
        owners: list[PreparedAuthRuntime] = []

        def capture_runtime(  # noqa: PLR0913 - existing composition signature
            engine: AsyncEngine,
            cache: SharedCache,
            store: PublicationStore,
            metadata: MetadataPublication,
            policy: AuthenticationPolicy,
            authorizer: RecordAuthorization,
        ) -> PreparedAuthRuntime:
            runtime = PreparedAuthRuntime(
                engine, cache, store, metadata, policy, authorizer
            )
            owners.append(runtime)
            return runtime

        await h.install_runtime()
        app = create_app(settings)
        with patch(
            "mp_crm.bootstrap.prepared_cache.PreparedAuthRuntime", capture_runtime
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
                csrf, _ = await login_client(client)
                runtime = owners[0]
                container = cast("AsyncContainer", app.state.dishka_container)
                # Reuse the actual HTTP session, including its CSRF digest.
                token = client.cookies.get("mp_crm_python_session")
                assert token is not None
                ready = await runtime.sessions.read(
                    token_digest(token), now=datetime.now(UTC)
                )
                runtime.sessions.queue_touch(
                    replace(
                        ready.session,
                        last_seen_at=ready.session.last_seen_at + timedelta(seconds=1),
                    )
                )
                created = await client.post(
                    "/api/iam/integrations",
                    headers={"X-CSRF-Token": csrf},
                    json={"displayName": "n8n production", "roleIds": [str(role.id)]},
                )
                assert created.status_code == HTTPStatus.CREATED, created.text
                grant = IntegrationGrantResponse.model_validate(created.json())
                assert grant.role_ids == [role.id]
                assert created.headers["cache-control"] == "no-store"
                authenticated = await client.get(
                    "/api/openapi.json",
                    headers={"Authorization": f"Bearer {grant.token}"},
                )
                assert authenticated.status_code == HTTPStatus.OK, authenticated.text
                rotated = await client.post(
                    f"/api/iam/integrations/{grant.user.id}/key",
                    headers={"X-CSRF-Token": csrf},
                )
                assert rotated.status_code == HTTPStatus.OK, rotated.text
                replacement = IntegrationGrantResponse.model_validate(rotated.json())
                assert replacement.user.id == grant.user.id
                assert replacement.role_ids == grant.role_ids
                assert replacement.token != grant.token
                for key, expected in (
                    (grant.token, HTTPStatus.UNAUTHORIZED),
                    (replacement.token, HTTPStatus.OK),
                ):
                    response = await client.get(
                        "/api/openapi.json", headers={"Authorization": f"Bearer {key}"}
                    )
                    assert response.status_code == expected, response.text
                await assert_key_recovery(
                    client,
                    runtime,
                    replacement,
                    csrf,
                    await container.get(ICacheBackend),
                )

    run_identity_scenario(scenario, timeout=60)
