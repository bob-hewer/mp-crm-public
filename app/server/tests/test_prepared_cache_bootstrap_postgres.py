"""Real composition shares prepared metadata/workflow owners across read services."""

from __future__ import annotations

import asyncio
import os
from http import HTTPStatus
from typing import TYPE_CHECKING
from unittest.mock import patch
from uuid import uuid4

import httpx
import pytest
from sqlalchemy import func, select, text
from sqlalchemy.pool import AsyncAdaptedQueuePool

from mp_crm.bootstrap import create_app
from mp_crm.bootstrap.container import create_container
from mp_crm.bootstrap.prepared_cache import prepared_caches
from mp_crm.core.access.operation_state import (
    AccessOperationState,
    prepared_access_scope,
)
from mp_crm.core.config import Settings
from mp_crm.core.configuration.errors import ConfigurationUnavailableError
from mp_crm.core.configuration.i_repository import IConfigurationRepository
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.profiling import request_profile
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.orm.auth.prepared_runtime import PreparedAuthRuntime
from mp_crm.orm.database import Database
from mp_crm.orm.execution.cache_revisions import read_revisions
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.presentation.i_layout_repository import ILayoutRepository
from mp_crm.records.operation_scope import record_operation
from mp_crm.records.registry import Registry
from tests.prepared_cache_support import capture_request_sql
from tests.test_auth_postgres import ORIGIN
from tests.test_identity_postgres import password_value, run_identity_scenario
from tests.test_registry_publication_stamp_postgres import document, publish

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncConnection

    from mp_crm.orm.execution.cache_revisions import CacheDomain
    from tests.test_identity_postgres import IdentityHarness

_REDIS_URL = os.environ.get("MP_CRM_TEST_REDIS_URL")
pytestmark = pytest.mark.integration


def test_composed_configuration_reads_do_not_run_sql() -> None:
    if _REDIS_URL is None:
        pytest.skip("Set MP_CRM_TEST_REDIS_URL to disposable Redis")

    async def scenario(h: IdentityHarness) -> None:
        await h.bootstrap()
        settings = Settings.model_validate(
            h.settings.model_dump()
            | {
                "cache_redis_url": _REDIS_URL,
                "cache_namespace": "prepared-bootstrap-" + uuid4().hex,
                "cache_timeout_seconds": 1,
                "request_profiling_enabled": False,
            }
        )
        await h.install_runtime()
        container = create_container(settings)
        try:
            async with prepared_caches(container):
                registry = await container.get(Registry)
                raw = await container.get(SqlAlchemyUnitOfWork)
                uow = await container.get(IUnitOfWork)
                workflows = await container.get(IWorkflowExecutionRepository)
                resources = await container.get(IConfigurationRepository)
                layouts = await container.get(ILayoutRepository)

                async def read() -> None:
                    definition = await registry.get(raw.session, "User")
                    assert await workflows.published_actions("User", "table") == ()
                    assert "translations" in await resources.resources()
                    assert await layouts.prepared(definition.id, "detail") is not None

                with (
                    prepared_access_scope(AccessOperationState()),
                    record_operation(frozenset()),
                    capture_request_sql(),
                    request_profile() as profile,
                ):
                    await uow.execute(read, read=True)
                    assert not profile.sql
        finally:
            await container.close()

    run_identity_scenario(scenario)


def test_http_auth_metadata_actions_and_resources_have_no_source_sql() -> None:
    if _REDIS_URL is None:
        pytest.skip("Set MP_CRM_TEST_REDIS_URL to disposable Redis")

    async def scenario(h: IdentityHarness) -> None:
        await h.bootstrap()
        await publish(h, (document("Cached"),))
        settings = Settings.model_validate(
            h.settings.model_dump()
            | {
                "cache_redis_url": _REDIS_URL,
                "cache_namespace": "prepared-http-" + uuid4().hex,
                "cache_timeout_seconds": 1,
                "request_profiling_enabled": False,
            }
        )
        await h.install_runtime()
        app = create_app(settings)
        async with (
            app.router.lifespan_context(app),
            httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url=ORIGIN,
                headers={"Origin": ORIGIN},
                trust_env=False,
            ) as client,
        ):
            with request_profile() as login_profile:
                login = await client.post(
                    "/api/auth/login",
                    json={"email": "admin@example.com", "password": password_value()},
                )
                assert login_profile.sql
            assert login.status_code == HTTPStatus.OK, login.text
            for path in (
                "/api/metadata/objects",
                "/api/metadata/objects/User",
                "/api/workflow-actions?object_key=Cached&surface=table",
                "/api/layouts/Cached/detail",
                "/api/ui/navigation",
                "/api/ui/preferences",
                "/api/ui/translations/ru",
            ):
                with request_profile() as profile:
                    response = await client.get(path)
                    assert response.status_code == HTTPStatus.OK, (path, response.text)
                    assert not profile.sql, (path, profile.sql)
            saved = await client.put(
                "/api/ui/preferences",
                headers={"X-CSRF-Token": login.json()["csrfToken"]},
                json={"expectedVersion": 0, "values": {"theme": "dark"}},
            )
            assert saved.status_code == HTTPStatus.OK, saved.text
            with request_profile() as profile:
                current = await client.get("/api/ui/preferences")
                assert current.status_code == HTTPStatus.OK, current.text
                assert current.json()["version"] == 1
                assert current.json()["values"]["theme"] == "dark"
                assert not profile.sql
            logout = await client.post(
                "/api/auth/logout",
                headers={"X-CSRF-Token": login.json()["csrfToken"]},
            )
            assert logout.status_code == HTTPStatus.NO_CONTENT, logout.text

    with capture_request_sql():
        run_identity_scenario(scenario)


def test_failed_prepared_startup_releases_observer_connection() -> None:
    if _REDIS_URL is None:
        pytest.skip("Set MP_CRM_TEST_REDIS_URL to disposable Redis")

    async def scenario(h: IdentityHarness) -> None:
        await h.bootstrap()
        await h.install_runtime()
        settings = Settings.model_validate(
            h.settings.model_dump()
            | {
                "cache_redis_url": _REDIS_URL,
                "cache_namespace": "failed-startup-" + uuid4().hex,
                "cache_timeout_seconds": 1,
            }
        )
        app = create_app(settings)
        database = await app.state.dishka_container.get(Database)
        pool = database.engine.pool
        assert isinstance(pool, AsyncAdaptedQueuePool)

        armed = asyncio.Event()
        sampling = asyncio.Event()
        stopped = asyncio.Event()
        pids: list[int] = []

        async def blocked_sample(
            connection: AsyncConnection,
        ) -> dict[CacheDomain, int]:
            if not armed.is_set():
                return await read_revisions(connection)

            pid = await connection.scalar(select(func.pg_backend_pid()))
            assert isinstance(pid, int)
            pids.append(pid)
            sampling.set()
            try:
                await asyncio.Event().wait()
            finally:
                stopped.set()
            return await read_revisions(connection)

        async def fail_start(_runtime: PreparedAuthRuntime) -> None:
            armed.set()
            await asyncio.wait_for(sampling.wait(), timeout=5)
            assert not stopped.is_set()
            raise ConfigurationUnavailableError

        with (
            patch(
                "mp_crm.orm.cache_revision_observer.read_revisions",
                side_effect=blocked_sample,
            ),
            patch(
                "mp_crm.orm.cache_revision_observer._SAMPLE_TIMEOUT_SECONDS",
                10,
            ),
            patch.object(PreparedAuthRuntime, "start", new=fail_start),
            pytest.raises(ConfigurationUnavailableError),
        ):
            async with app.router.lifespan_context(app):
                pytest.fail("Application must not start after preparation failure")

        assert stopped.is_set()
        assert len(pids) == 1
        assert app.state.dishka_container_closed is True
        assert pool.checkedout() == 0

        # A disconnected PostgreSQL backend may take a moment to disappear.
        # Never terminate it or hide a leaked connection.
        async with asyncio.timeout(5):
            while True:
                async with h.database.engine.connect() as connection:
                    remaining = await connection.scalar(
                        text("SELECT count(*) FROM pg_stat_activity WHERE pid = :pid"),
                        {"pid": pids[0]},
                    )
                if remaining == 0:
                    break
                await asyncio.sleep(0.05)

    run_identity_scenario(scenario)
