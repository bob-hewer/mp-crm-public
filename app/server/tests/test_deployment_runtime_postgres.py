"""Runtime admission reads the release receipt before any consumer starts work."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING

import pytest
from sqlalchemy import inspect, select

from mp_crm.bootstrap import prepared_cache, worker_cli
from mp_crm.bootstrap.application import create_app
from mp_crm.bootstrap.container import create_container
from mp_crm.bootstrap.prepared_cache import prepared_caches
from mp_crm.bootstrap.publisher_cli import create_publisher_app
from mp_crm.bootstrap.system_resources import system_catalogue
from mp_crm.core.config import Settings
from mp_crm.core.identity.errors import IdentitySchemaError
from mp_crm.orm.deployment_runtime import verify_deployment_runtime
from mp_crm.orm.deployment_state import CONTRACTS, STATE, record_deployment
from mp_crm.orm.factory_schema import (
    FACTORY_METADATA,
    factory_digest,
    store_factory_baseline,
)
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from pathlib import Path

    from sqlalchemy.ext.asyncio import AsyncConnection

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
VERSION = "0.1.0-alpha.1"
OTHER_DIGEST = "0" * 64


def _package_version(_distribution: str) -> str:
    return VERSION


async def _receipt(connection: AsyncConnection) -> str:
    definitions = system_catalogue().definitions()
    digest = factory_digest(definitions)
    await connection.run_sync(FACTORY_METADATA.create_all)
    await store_factory_baseline(connection, definitions, retired=())
    await record_deployment(connection, VERSION, digest, {}, immutable=True)
    return digest


def test_matching_runtime_receipt_is_read_only_and_retains_history() -> None:
    async def scenario(h: IdentityHarness) -> None:
        async with h.database.engine.begin() as connection:
            digest = await _receipt(connection)
            await connection.exec_driver_sql(
                "INSERT INTO mp_deployment_contract "
                "(version, format_version, factory_digest, service_contract) "
                "VALUES ('1.4.99', 2, 'historical', '{}'::jsonb)"
            )
        async with h.database.engine.begin() as connection:
            await connection.exec_driver_sql("SET TRANSACTION READ ONLY")
            await verify_deployment_runtime(connection, VERSION, digest)
            assert await connection.scalar(select(STATE.c.version)) == VERSION
            assert tuple(
                await connection.scalars(
                    select(CONTRACTS.c.version).order_by(CONTRACTS.c.version)
                )
            ) == (VERSION, "1.4.99")

    run_identity_scenario(scenario)


def test_runtime_rejects_missing_receipt_without_creating_storage() -> None:
    async def scenario(h: IdentityHarness) -> None:
        async with h.database.engine.begin() as connection:
            for name in (
                "mp_deployment_state",
                "mp_deployment_contract",
                "mp_factory_schema",
            ):
                await connection.exec_driver_sql(f"DROP TABLE IF EXISTS {name}")
        async with h.database.engine.begin() as connection:
            before = await connection.run_sync(
                lambda sync: inspect(sync).get_table_names()
            )
            await connection.exec_driver_sql("SET TRANSACTION READ ONLY")
            with pytest.raises(
                IdentitySchemaError, match="Missing installed deployment"
            ):
                await verify_deployment_runtime(connection, VERSION, OTHER_DIGEST)
            assert (
                await connection.run_sync(lambda sync: inspect(sync).get_table_names())
                == before
            )

    run_identity_scenario(scenario)


@pytest.mark.parametrize(
    "statements",
    [
        pytest.param(("DROP TABLE mp_deployment_state",), id="missing-state-table"),
        pytest.param(
            ("DROP TABLE mp_deployment_contract",), id="missing-contract-table"
        ),
        pytest.param(("DROP TABLE mp_factory_schema",), id="missing-factory-table"),
        pytest.param(("DELETE FROM mp_deployment_state",), id="missing-state-row"),
        pytest.param(
            ("DELETE FROM mp_deployment_contract",), id="missing-contract-row"
        ),
        pytest.param(("DELETE FROM mp_factory_schema",), id="missing-factory-row"),
        pytest.param(
            ("UPDATE mp_deployment_state SET version = '1.5.1'",),
            id="different-version",
        ),
        pytest.param(
            ("UPDATE mp_deployment_state SET format_version = 1",), id="state-format"
        ),
        pytest.param(
            ("UPDATE mp_deployment_contract SET format_version = 1",),
            id="contract-format",
        ),
        pytest.param(
            ("UPDATE mp_deployment_state SET factory_digest = 'wrong'",),
            id="state-digest",
        ),
        pytest.param(
            ("UPDATE mp_deployment_contract SET factory_digest = 'wrong'",),
            id="contract-digest",
        ),
        pytest.param(
            ("UPDATE mp_factory_schema SET factory_digest = 'wrong'",),
            id="factory-digest",
        ),
        pytest.param(
            ("UPDATE mp_factory_schema SET snapshot = '{}'",), id="factory-snapshot"
        ),
        pytest.param(
            ("ALTER TABLE mp_deployment_state DROP COLUMN version",),
            id="malformed-state",
        ),
        pytest.param(
            (
                (
                    "ALTER TABLE mp_deployment_state "
                    "DROP CONSTRAINT ck_deployment_state_singleton"
                ),
                "UPDATE mp_deployment_state SET singleton = false",
            ),
            id="non-singleton-state",
        ),
        pytest.param(
            (
                (
                    "ALTER TABLE mp_deployment_state "
                    "DROP CONSTRAINT ck_deployment_state_singleton"
                ),
                (
                    "INSERT INTO mp_deployment_state "
                    "SELECT false, format_version, version, factory_digest "
                    "FROM mp_deployment_state"
                ),
            ),
            id="duplicate-state",
        ),
        pytest.param(
            (
                (
                    "ALTER TABLE mp_deployment_contract "
                    "DROP CONSTRAINT mp_deployment_contract_pkey"
                ),
                (
                    "INSERT INTO mp_deployment_contract "
                    "SELECT * FROM mp_deployment_contract"
                ),
            ),
            id="duplicate-target-contract",
        ),
        pytest.param(
            (
                (
                    "ALTER TABLE mp_factory_schema "
                    "DROP CONSTRAINT ck_factory_schema_format"
                ),
                "UPDATE mp_factory_schema SET format_version = 2",
            ),
            id="factory-format",
        ),
        pytest.param(
            (
                (
                    "ALTER TABLE mp_factory_schema "
                    "DROP CONSTRAINT ck_factory_schema_singleton"
                ),
                (
                    "INSERT INTO mp_factory_schema "
                    "SELECT false, format_version, factory_digest, snapshot, "
                    "snapshot_digest "
                    "FROM mp_factory_schema"
                ),
            ),
            id="duplicate-factory",
        ),
    ],
)
def test_invalid_runtime_receipt_fails_closed(statements: tuple[str, ...]) -> None:
    async def scenario(h: IdentityHarness) -> None:
        async with h.database.engine.begin() as connection:
            digest = await _receipt(connection)
            for statement in statements:
                await connection.exec_driver_sql(statement)
        async with h.database.engine.begin() as connection:
            before = await connection.run_sync(
                lambda sync: inspect(sync).get_table_names()
            )
            await connection.exec_driver_sql("SET TRANSACTION READ ONLY")
            with pytest.raises(IdentitySchemaError):
                await verify_deployment_runtime(connection, VERSION, digest)
        async with h.database.engine.connect() as connection:
            assert (
                await connection.run_sync(lambda sync: inspect(sync).get_table_names())
                == before
            )

    run_identity_scenario(scenario)


def test_runtime_rejects_valid_but_different_installed_factory_baseline() -> None:
    async def scenario(h: IdentityHarness) -> None:
        async with h.database.engine.begin() as connection:
            digest = await _receipt(connection)
            definitions = system_catalogue().definitions()
            await store_factory_baseline(connection, definitions[:-1], retired=())
        async with h.database.engine.connect() as connection:
            with pytest.raises(IdentitySchemaError, match="Installed factory schema"):
                await verify_deployment_runtime(connection, VERSION, digest)

    run_identity_scenario(scenario)


@pytest.mark.parametrize("redis", [False, True])
def test_guard_precedes_cache_bootstrap(
    monkeypatch: pytest.MonkeyPatch, *, redis: bool
) -> None:
    monkeypatch.setattr(prepared_cache, "version", _package_version)

    async def scenario(h: IdentityHarness) -> None:
        settings = Settings.model_validate(
            h.settings.model_dump()
            | ({"cache_redis_url": "redis://127.0.0.1:1/0"} if redis else {})
        )
        container = create_container(settings)
        try:
            with pytest.raises(IdentitySchemaError):
                async with prepared_caches(container):
                    pytest.fail("An incompatible runtime entered its ready state")
        finally:
            await container.close()

    run_identity_scenario(scenario)


def test_matching_runtime_enters_non_redis_prepared_context(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(prepared_cache, "version", _package_version)

    async def scenario(h: IdentityHarness) -> None:
        async with h.database.engine.begin() as connection:
            await _receipt(connection)
        async with prepared_caches(h.container):
            assert h.settings.cache_redis_url.get_secret_value() == ""

    run_identity_scenario(scenario)


@pytest.mark.parametrize("consumer", ["http", "publisher", "worker"])
def test_every_runtime_consumer_rejects_before_serving_or_processing(
    monkeypatch: pytest.MonkeyPatch, consumer: str
) -> None:
    monkeypatch.setattr(prepared_cache, "version", _package_version)

    async def scenario(h: IdentityHarness) -> None:
        if consumer == "worker":

            def settings(_path: Path | None = None) -> Settings:
                return h.settings

            monkeypatch.setattr(worker_cli, "load_settings", settings)
            with pytest.raises(IdentitySchemaError):
                await asyncio.to_thread(worker_cli.main, ["--once"])
            return
        app = (
            create_app(h.settings)
            if consumer == "http"
            else create_publisher_app(h.settings)
        )
        with pytest.raises(IdentitySchemaError):
            async with app.router.lifespan_context(app):
                pytest.fail("An incompatible HTTP runtime reached its ready state")
        assert app.state.dishka_container_closed is True

    run_identity_scenario(scenario)
