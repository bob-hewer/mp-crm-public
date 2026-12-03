"""Prepared authentication through actual HTTP/DI and disposable PG/Redis."""

from __future__ import annotations

import asyncio
import json
import os
from contextlib import asynccontextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from http import HTTPStatus
from time import perf_counter
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import httpx
import pytest
from pydantic import ValidationError
from sqlalchemy import event

from mp_crm.bootstrap import create_app
from mp_crm.bootstrap.container import create_container
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.models import Permission
from mp_crm.core.cache import CacheMetrics, SharedCache
from mp_crm.core.cache.i_backend import CacheBackendError, ICacheBackend
from mp_crm.core.config import Settings
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.orm.database import Database
from mp_crm.records.definitions import parse_definition
from mp_crm.records.reader import RecordReader
from mp_crm.records.schema import SchemaApplier
from tests.test_access_postgres import (
    BUSINESS,
    Case,
    assign_test_role,
    business_definition,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import ORIGIN
from tests.test_identity_postgres import IdentityHarness, run_identity_scenario

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator

    from dishka import AsyncContainer
    from sqlalchemy.engine import Connection

pytestmark = pytest.mark.integration
_REDIS_URL = os.environ.get("MP_CRM_TEST_REDIS_URL")
_REQUEST = ContextVar("policy_test_request", default=False)
_OUTAGE_BOUND_SECONDS = 3
_PROPAGATION_SECONDS = 1.05
_DEFAULT_TTL_SECONDS = 60


@dataclass
class CacheCalls:
    gets: list[str] = field(default_factory=list[str])
    puts: list[tuple[str, int]] = field(default_factory=list[tuple[str, int]])
    fault: str = ""


@dataclass
class HttpFixture:
    client: httpx.AsyncClient
    harness: IdentityHarness
    case: Case
    cache: SharedCache
    database: Database
    backend: ICacheBackend
    calls: CacheCalls
    record_id: str

    @property
    def detail_url(self) -> str:
        return f"/api/records/{BUSINESS}/{self.record_id}"

    @property
    def table_url(self) -> str:
        return f"/api/views/{BUSINESS}/table/query"


@asynccontextmanager
async def http_fixture(
    harness: IdentityHarness, overrides: dict[str, object] | None = None
) -> AsyncGenerator[HttpFixture]:
    settings = Settings.model_validate(
        harness.settings.model_dump()
        | {
            "cache_policy_inputs_enabled": True,
            "cache_timeout_seconds": 0.1,
            "request_profiling_enabled": False,
            "cache_redis_url": _REDIS_URL or "",
            "cache_namespace": f"policy_di_{uuid4().hex}",
        }
        | (overrides or {})
    )
    if _REDIS_URL is None and not overrides:
        pytest.skip("MP_CRM_TEST_REDIS_URL must name the disposable Redis")
    await harness.bootstrap()
    await harness.install_runtime()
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
        container = cast("AsyncContainer", app.state.dishka_container)
        cache = await container.get(SharedCache)
        assert cache is await container.get(SharedCache)
        policies = await container.get(IAccessRepository)
        assert policies is await container.get(IAccessRepository)
        backend = await container.get(ICacheBackend)
        database = await container.get(Database)
        calls = CacheCalls()
        original_get = backend.get
        original_put = backend.put

        async def observe_get(key: str, /) -> bytes | None:
            if _REQUEST.get():
                calls.gets.append(key)
            if calls.fault == "get_error":
                raise CacheBackendError
            if calls.fault == "get_timeout":
                await asyncio.sleep(settings.cache_timeout_seconds * 2)
            return await original_get(key)

        async def observe_put(key: str, value: bytes, ttl_ms: int, /) -> bool:
            if _REQUEST.get():
                calls.puts.append((key, ttl_ms))
            if calls.fault == "put_error":
                raise CacheBackendError
            return await original_put(key, value, ttl_ms)

        with pytest.MonkeyPatch.context() as patch:
            patch.setattr(backend, "get", observe_get)
            patch.setattr(backend, "put", observe_put)
            try:
                case = await setup_access_scenario(client, harness)
                await permission_rules(
                    harness,
                    case,
                    Permission(BUSINESS, "read", "all"),
                    Permission(BUSINESS, "create", "all"),
                    Permission(BUSINESS, "update", "all"),
                    Permission(BUSINESS, "read", "denied", "secret"),
                )
                await assign_test_role(harness, case)
                await asyncio.sleep(_PROPAGATION_SECONDS)
                created = await client.post(
                    f"/api/records/{BUSINESS}",
                    headers=case.admin_headers,
                    json={
                        "modelRevision": case.model_revision,
                        "values": {
                            "name": "Visible",
                            "secret": "Private",
                            "priority": 7,
                        },
                    },
                )
                assert created.status_code == HTTPStatus.CREATED, created.text
                await asyncio.sleep(_PROPAGATION_SECONDS)
                yield HttpFixture(
                    client,
                    harness,
                    case,
                    cache,
                    database,
                    backend,
                    calls,
                    str(created.json()["id"]),
                )
            finally:
                for key in set(calls.gets) | {key for key, _ttl in calls.puts}:
                    await backend.invalidate(key)


async def measure_request(
    fixture: HttpFixture,
    method: str,
    path: str,
    *,
    admin: bool = False,
) -> tuple[httpx.Response, tuple[str, ...], float]:
    statements: list[str] = []

    def observe(
        _connection: Connection,
        _cursor: object,
        statement: str,
        _parameters: object,
        _context: object,
        _many: object,
    ) -> None:
        if _REQUEST.get():
            statements.append(statement)

    engine = fixture.database.engine.sync_engine
    event.listen(engine, "before_cursor_execute", observe)
    start = perf_counter()
    token = _REQUEST.set(True)
    try:
        result = await fixture.client.request(
            method,
            path,
            json={} if method == "POST" else None,
            headers=fixture.case.admin_headers
            if admin
            else fixture.case.member_headers,
        )
        return result, tuple(statements), perf_counter() - start
    finally:
        _REQUEST.reset(token)
        event.remove(engine, "before_cursor_execute", observe)


def test_default_settings_remain_off_and_ttl_is_finite_positive() -> None:
    settings = Settings.model_validate({})
    assert settings.cache_policy_inputs_enabled is False
    assert settings.cache_policy_inputs_ttl_seconds == _DEFAULT_TTL_SECONDS
    for invalid in (0, -1, float("inf"), float("nan")):
        with pytest.raises(ValidationError):
            Settings.model_validate({"cache_policy_inputs_ttl_seconds": invalid})


def test_policy_environment_mapping(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MP_CRM_CACHE_POLICY_INPUTS_ENABLED", "false")
    monkeypatch.setenv("MP_CRM_CACHE_POLICY_INPUTS_TTL_SECONDS", "60")
    defaults = Settings()
    assert defaults.cache_policy_inputs_enabled is False
    assert defaults.cache_policy_inputs_ttl_seconds == _DEFAULT_TTL_SECONDS
    configured_ttl = 17
    monkeypatch.setenv("MP_CRM_CACHE_POLICY_INPUTS_ENABLED", "true")
    monkeypatch.setenv("MP_CRM_CACHE_POLICY_INPUTS_TTL_SECONDS", str(configured_ttl))
    opt_in = Settings()
    assert opt_in.cache_policy_inputs_enabled is True
    assert opt_in.cache_policy_inputs_ttl_seconds == configured_ttl


@pytest.mark.parametrize("enabled", [False, True])
def test_policy_provider_composes_without_postgres_or_redis(*, enabled: bool) -> None:
    async def scenario() -> None:
        container = create_container(
            Settings.model_validate(
                {"cache_policy_inputs_enabled": enabled, "cache_redis_url": ""}
            )
        )
        try:
            policies = await container.get(IAccessRepository)
            assert policies is await container.get(IAccessRepository)
            cache = await container.get(SharedCache)
            assert cache.metrics() == CacheMetrics(0, 0, 0)
        finally:
            await container.close()

    asyncio.run(scenario())


def test_unconfigured_redis_preserves_sql_path_and_performs_no_cache_io() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        async with http_fixture(
            harness,
            {
                "cache_policy_inputs_enabled": False,
                "cache_redis_url": "",
            },
        ) as fixture:
            for method, path in (
                ("POST", fixture.table_url),
                ("GET", fixture.detail_url),
            ):
                first, first_sql, _elapsed = await measure_request(
                    fixture, method, path
                )
                second, second_sql, _elapsed = await measure_request(
                    fixture, method, path
                )
                assert first.status_code == second.status_code == HTTPStatus.OK
                assert first.json() == second.json()
                assert first_sql == second_sql
                assert any("access_role_permission" in sql for sql in first_sql)
            assert fixture.calls.gets == fixture.calls.puts == []
            assert fixture.cache.metrics() == CacheMetrics(0, 0, 0)

    run_identity_scenario(scenario)


def test_prepared_http_first_and_repeat_reads_and_role_revocation() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        async with http_fixture(harness) as fixture:
            cold, cold_sql, cold_s = await measure_request(
                fixture, "POST", fixture.table_url
            )
            assert cold.status_code == HTTPStatus.OK, cold.text
            assert "secret" not in cold.json()["items"][0]["values"]
            warm, warm_sql, warm_s = await measure_request(
                fixture, "POST", fixture.table_url
            )
            assert warm.status_code == HTTPStatus.OK, warm.text
            assert cold.json() == warm.json()
            for statements in (cold_sql, warm_sql):
                assert not any(
                    marker in sql
                    for sql in statements
                    for marker in (
                        "access_role_permission",
                        "access_group_member",
                        "auth_session",
                    )
                )
            assert fixture.calls.gets
            assert fixture.calls.puts == []  # Reads never prepare or fill.
            card, card_sql, card_s = await measure_request(
                fixture, "GET", fixture.detail_url
            )
            assert card.status_code == HTTPStatus.OK, card.text
            assert card.json()["values"] == {"name": "Visible", "priority": 7}
            assert not any("access_role_permission" in sql for sql in card_sql)
            print(  # noqa: T201 - ignored runtime evidence from actual HTTP/SQL
                json.dumps(
                    {
                        "policy_cache_bootstrap": {
                            "cold_table_sql": len(cold_sql),
                            "warm_table_sql": len(warm_sql),
                            "warm_card_sql": len(card_sql),
                            "cold_table_ms": round(cold_s * 1000, 3),
                            "warm_table_ms": round(warm_s * 1000, 3),
                            "warm_card_ms": round(card_s * 1000, 3),
                            "request_cache_writes": len(fixture.calls.puts),
                        }
                    }
                )
            )
            await assign_test_role(harness, fixture.case, enabled=False)
            await asyncio.sleep(_PROPAGATION_SECONDS)
            for method, path in (
                ("POST", fixture.table_url),
                ("GET", fixture.detail_url),
            ):
                denied, _sql, _elapsed = await measure_request(fixture, method, path)
                assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text
                assert not any("access_role_permission" in item for item in _sql)

    run_identity_scenario(scenario)


@pytest.mark.parametrize("mode", ["all", "subset", "none"])
def test_current_metadata_and_projection_modes_survive_warm_cache(mode: str) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        async with http_fixture(harness) as fixture:
            denied = () if mode == "all" else ("secret",)
            if mode == "none":
                denied = ("name", "secret", "priority")
            await permission_rules(
                harness,
                fixture.case,
                Permission(BUSINESS, "read", "all"),
                *(Permission(BUSINESS, "read", "denied", key) for key in denied),
            )
            await asyncio.sleep(_PROPAGATION_SECONDS)
            cold, _sql, _elapsed = await measure_request(
                fixture, "GET", fixture.detail_url
            )
            warm, _sql, _elapsed = await measure_request(
                fixture, "GET", fixture.detail_url
            )
            assert cold.status_code == warm.status_code == HTTPStatus.OK
            assert cold.json() == warm.json()
            assert set(warm.json()["values"]) == {"name", "secret", "priority"} - set(
                denied
            )
            document = business_definition()
            cast("dict[str, object]", document["fields"])["extra"] = {
                "type": "short_text",
                "defaultValue": "New field",
            }
            applier = await harness.container.get(SchemaApplier)
            async with harness.database.engine.begin() as connection:
                await applier.apply_definitions(
                    connection, [parse_definition(document)]
                )
            await asyncio.sleep(_PROPAGATION_SECONDS)
            current, _sql, _elapsed = await measure_request(
                fixture, "GET", fixture.detail_url
            )
            assert current.status_code == HTTPStatus.OK, current.text
            assert current.json()["modelRevision"] != warm.json()["modelRevision"]
            assert current.json()["values"]["extra"] == "New field"
            assert set(current.json()["values"]) == set(warm.json()["values"]) | {
                "extra"
            }
            assert not any("access_role_permission" in sql for sql in _sql)
            assert fixture.calls.puts == []
            current_warm, _sql, _elapsed = await measure_request(
                fixture, "GET", fixture.detail_url
            )
            assert current_warm.json() == current.json()

    run_identity_scenario(scenario)


def test_admin_write_and_fresh_account_block_bypass_policy_cache() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        async with http_fixture(harness) as fixture:
            first, _sql, _elapsed = await measure_request(
                fixture, "GET", fixture.detail_url
            )
            assert first.status_code == HTTPStatus.OK, first.text
            admin, _sql, _elapsed = await measure_request(
                fixture, "GET", fixture.detail_url, admin=True
            )
            assert admin.status_code == HTTPStatus.OK
            assert admin.json()["values"] == {
                "name": "Visible",
                "secret": "Private",
                "priority": 7,
            }
            patched = await fixture.client.patch(
                fixture.detail_url,
                headers=fixture.case.member_headers,
                json={
                    "expectedVersion": first.json()["version"],
                    "modelRevision": first.json()["modelRevision"],
                    "values": {"name": "Edited"},
                },
            )
            assert patched.status_code == HTTPStatus.OK, patched.text
            reader = await harness.container.get(RecordReader)
            uow = await harness.container.get(IUnitOfWork)
            user = await uow.execute(
                lambda: reader.get("User", fixture.case.member_id), read=True
            )
            administration = await harness.container.get(UserAdministration)
            await administration.set_blocked(
                fixture.case.admin_id,
                fixture.case.member_id,
                user.version,
                blocked=True,
            )
            await asyncio.sleep(_PROPAGATION_SECONDS)
            blocked, _sql, _elapsed = await measure_request(
                fixture, "GET", fixture.detail_url
            )
            assert blocked.status_code == HTTPStatus.UNAUTHORIZED, blocked.text

    run_identity_scenario(scenario)


@pytest.mark.parametrize("fault", ["get_error", "get_timeout", "put_error"])
def test_missing_or_unavailable_prepared_auth_fails_closed_without_sql_fallback(
    fault: str,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        async with http_fixture(harness) as fixture:
            first, _sql, _elapsed = await measure_request(
                fixture, "GET", fixture.detail_url
            )
            assert first.status_code == HTTPStatus.OK
            snapshot_keys = [
                key for key in fixture.calls.gets if ":session-authentication:" in key
            ]
            assert snapshot_keys
            fixture.calls.fault = fault
            assert await fixture.backend.invalidate(snapshot_keys[-1])
            failed, sql, elapsed = await measure_request(
                fixture, "GET", fixture.detail_url
            )
            assert failed.status_code == HTTPStatus.SERVICE_UNAVAILABLE, failed.text
            assert sql == ()  # No source-auth fallback, nor protected record read.
            assert elapsed < _OUTAGE_BOUND_SECONDS
            assert fixture.calls.puts == []  # Recovery belongs to the producer.
            fixture.calls.fault = ""

    run_identity_scenario(scenario)
