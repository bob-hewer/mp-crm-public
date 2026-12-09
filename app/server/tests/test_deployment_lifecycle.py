"""The first managed deployment retains its gate across interrupted work."""

import asyncio
import json
import os
from collections.abc import Generator
from contextlib import contextmanager
from pathlib import Path
from typing import TYPE_CHECKING
from unittest.mock import AsyncMock
from urllib.parse import urlsplit
from uuid import uuid4

import psycopg
import pytest
from psycopg import sql
from pydantic import SecretStr
from sqlalchemy import text
from sqlalchemy.engine import make_url
from sqlalchemy.schema import CreateSchema

from mp_crm.bootstrap import deployment_lifecycle as deployment
from mp_crm.bootstrap import system_resources
from mp_crm.bootstrap.container import create_container
from mp_crm.bootstrap.deployment_packages import Catalog, service_hashes
from mp_crm.bootstrap.execution_runtime import prepared_execution
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.identity.errors import IdentitySchemaError
from mp_crm.core.identity.user_state import account_email
from mp_crm.orm.deployment import storage_contract
from mp_crm.orm.execution.runtime_admission import RuntimeAdmission
from mp_crm.orm.factory_schema import read_factory_digest
from mp_crm.records.definitions import parse_definition
from tests.identity_database import owned_database
from tests.test_deployment_postgres import migrator
from tests.test_identity_postgres import identity_harness

if TYPE_CHECKING:
    from mp_crm.records.models import ObjectDefinition

RELEASE = "0.1.0-alpha.3"


def test_exclusive_volume_lease_waits_until_existing_runtime_leaves(
    tmp_path: Path,
) -> None:
    async def scenario() -> None:
        leased = asyncio.Event()

        async def transition() -> None:
            async with deployment.volume_lease(tmp_path, exclusive=True):
                leased.set()

        async with asyncio.TaskGroup() as group:
            async with deployment.volume_lease(tmp_path, exclusive=False):
                group.create_task(transition())
                with pytest.raises(TimeoutError):
                    await asyncio.wait_for(leased.wait(), timeout=0.1)
            await asyncio.wait_for(leased.wait(), timeout=2)

    asyncio.run(scenario())


def _integration_url() -> str:
    if url := os.environ.get("MP_CRM_TEST_DATABASE_URL"):
        return url
    pytest.skip("MP_CRM_TEST_DATABASE_URL must name the disposable PostgreSQL")


@contextmanager
def _ordinary_database() -> Generator[str]:
    raw_url = _integration_url()
    role = "owner_install_" + uuid4().hex
    password = uuid4().hex
    maintenance = make_url(raw_url).set(drivername="postgresql", database="postgres")
    with psycopg.connect(
        maintenance.render_as_string(hide_password=False), autocommit=True
    ) as connection:
        connection.execute(
            sql.SQL("CREATE ROLE {} LOGIN PASSWORD {}").format(
                sql.Identifier(role), sql.Literal(password)
            )
        )
        try:
            with owned_database(raw_url) as dedicated:
                url = make_url(dedicated)
                assert url.database is not None
                connection.execute(
                    sql.SQL("ALTER DATABASE {} OWNER TO {}").format(
                        sql.Identifier(url.database), sql.Identifier(role)
                    )
                )
                yield url.set(username=role, password=password).render_as_string(
                    hide_password=False
                )
        finally:
            connection.execute(sql.SQL("DROP ROLE {}").format(sql.Identifier(role)))


@pytest.mark.integration
def test_install_accepts_supplied_postgresql_superuser() -> None:
    async def scenario(url: str) -> None:
        namespace = "install_test_" + uuid4().hex
        async with identity_harness(url, namespace) as harness:
            engine = harness.database.engine
            async with engine.begin() as connection:
                await connection.execute(CreateSchema(namespace))
            await deployment.run_transition(harness.container, RELEASE)
            async with engine.connect() as connection:
                assert await deployment.completed_operation(connection, RELEASE)

    with owned_database(_integration_url()) as url:
        asyncio.run(scenario(url))


@pytest.mark.integration
def test_publication_retry_retains_operation_and_completed_install_is_read_only(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    original = ConfigurationAdministration.load_on_start

    async def fail_publication(
        _self: ConfigurationAdministration, *, upgrade: bool = False
    ) -> dict[str, object]:
        assert upgrade
        message = "Publication interrupted"
        raise RuntimeError(message)

    async def scenario(url: str) -> None:
        namespace = "install_test_" + uuid4().hex
        async with identity_harness(url, namespace) as harness:
            engine = harness.database.engine
            async with engine.begin() as connection:
                await connection.execute(CreateSchema(namespace))

            monkeypatch.setattr(
                ConfigurationAdministration, "load_on_start", fail_publication
            )
            with pytest.raises(RuntimeError, match="Publication interrupted"):
                await deployment.run_transition(harness.container, RELEASE)

            async with engine.connect() as connection:
                with pytest.raises(IdentitySchemaError, match="has not completed"):
                    await deployment.completed_operation(connection, RELEASE)
                interrupted = await connection.scalar(
                    text("SELECT identity FROM mp_crm_deployment.operation")
                )

            monkeypatch.setattr(ConfigurationAdministration, "load_on_start", original)
            await deployment.run_transition(harness.container, RELEASE)
            async with engine.connect() as connection:
                operation = await deployment.completed_operation(connection, RELEASE)
                assert operation == interrupted
                assert (
                    await connection.scalar(
                        text("SELECT version FROM mp_deployment_state")
                    )
                    == RELEASE
                )

            monkeypatch.setattr(
                ConfigurationAdministration, "load_on_start", fail_publication
            )
            assert not (await deployment.run_transition(harness.container, RELEASE))[
                "migrated"
            ]
            async with engine.connect() as connection:
                assert (
                    await deployment.completed_operation(connection, RELEASE)
                    == operation
                )

            with pytest.raises(IdentitySchemaError, match="Unsupported rollback"):
                await deployment.run_transition(harness.container, "0.1.0-alpha.2")
            async with engine.connect() as connection:
                assert (
                    await deployment.completed_operation(connection, RELEASE)
                    == operation
                )

    with _ordinary_database() as url:
        asyncio.run(scenario(url))


@pytest.mark.integration
def test_local_factory_refresh_retries_publication_after_schema_commit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    original_load = system_resources.load_definitions
    original_publish = ConfigurationAdministration.load_on_start

    def updated_catalogue(directory: Path) -> list[ObjectDefinition]:
        definitions = original_load(directory)
        for index, definition in enumerate(definitions):
            if definition.key == "Task":
                document = json.loads(definition.snapshot)
                document["fields"]["refreshProof"] = {"type": "short_text"}
                definitions[index] = parse_definition(document)
        return definitions

    publish = AsyncMock(side_effect=RuntimeError("Local publication interrupted"))

    async def scenario(url: str) -> None:
        namespace = "install_test_" + uuid4().hex
        async with identity_harness(url, namespace) as harness:
            engine = harness.database.engine
            async with engine.begin() as connection:
                await connection.execute(CreateSchema(namespace))
            await deployment.run_transition(harness.container, RELEASE)
            monkeypatch.setattr(system_resources, "load_definitions", updated_catalogue)
            monkeypatch.setattr(ConfigurationAdministration, "load_on_start", publish)
            async with create_container(harness.settings) as updated:
                with pytest.raises(RuntimeError, match="Local publication interrupted"):
                    await deployment.run_transition(
                        updated, RELEASE, local_refresh=True
                    )
                async with engine.connect() as connection:
                    assert (
                        await connection.scalar(
                            text("SELECT phase FROM mp_crm_deployment.operation")
                        )
                        == "schema_committed"
                    )
                publish.side_effect = RuntimeError(
                    "Local publication still interrupted"
                )
                with pytest.raises(
                    RuntimeError, match="Local publication still interrupted"
                ):
                    await deployment.run_transition(
                        updated, RELEASE, local_refresh=True
                    )
                monkeypatch.setattr(
                    ConfigurationAdministration, "load_on_start", original_publish
                )
                await deployment.run_transition(updated, RELEASE, local_refresh=True)
                async with engine.connect() as connection:
                    assert await deployment.completed_operation(connection, RELEASE)

    with _ordinary_database() as url:
        asyncio.run(scenario(url))


@pytest.mark.integration
def test_failed_redis_change_can_resume_with_previous_settings() -> None:
    redis_url = os.environ.get("MP_CRM_TEST_REDIS_URL")
    if not redis_url:
        pytest.skip("MP_CRM_TEST_REDIS_URL must name the disposable Redis")
    endpoint = urlsplit(redis_url)
    rejected_url = endpoint._replace(
        netloc="missing_fixture_user:invalid@" + endpoint.netloc.rsplit("@", 1)[-1]
    ).geturl()

    async def scenario(url: str) -> None:
        namespace = "install_test_" + uuid4().hex
        async with identity_harness(url, namespace) as harness:
            engine = harness.database.engine
            async with engine.begin() as connection:
                await connection.execute(CreateSchema(namespace))
            previous = harness.settings.model_copy(
                update={"cache_redis_url": SecretStr(redis_url)}
            )
            rejected = previous.model_copy(
                update={"cache_redis_url": SecretStr(rejected_url)}
            )
            async with create_container(previous) as installed:
                await deployment.run_transition(installed, RELEASE)
                async with create_container(rejected) as invalid:
                    with pytest.raises(
                        IdentitySchemaError, match="Redis deployment could not"
                    ):
                        await deployment.run_transition(invalid, RELEASE)
                async with engine.connect() as connection:
                    with pytest.raises(IdentitySchemaError, match="has not completed"):
                        await deployment.completed_operation(connection, RELEASE)
                await deployment.run_transition(installed, RELEASE)
                async with engine.connect() as connection:
                    assert await deployment.completed_operation(connection, RELEASE)

    with _ordinary_database() as url:
        asyncio.run(scenario(url))


@pytest.mark.integration
def test_install_closes_runtime_admission_and_waits_for_existing_writer(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    source = "0.1.0-alpha.2"
    monkeypatch.setenv("MP_CRM_SINGLE_DATABASE_OWNER", "1")

    def installed_version(_distribution_name: str) -> str:
        return source

    monkeypatch.setattr(deployment, "version", installed_version)

    async def scenario(url: str) -> None:
        namespace = "install_test_" + uuid4().hex
        async with (
            identity_harness(url, namespace) as harness,
            identity_harness(url, namespace) as installer,
        ):
            installer.settings.configuration_source_root = (
                harness.settings.configuration_source_root
            )
            engine = harness.database.engine
            async with engine.begin() as connection:
                await connection.execute(CreateSchema(namespace))
            await deployment.run_transition(installer.container, source)

            stopped = asyncio.Event()
            async with (
                asyncio.TaskGroup() as group,
                deployment.admitted_runtime(harness.container) as identity,
            ):
                assert identity is not None
                async with prepared_execution(
                    harness.container, stopped.set, deployment=identity
                ):
                    transition = group.create_task(
                        deployment.run_transition(
                            installer.container, RELEASE, local_refresh=True
                        )
                    )
                    await asyncio.wait_for(stopped.wait(), timeout=6)
                    assert not transition.done()
                    async with engine.connect() as connection:
                        assert (
                            await connection.scalar(
                                text("SELECT version FROM mp_deployment_state")
                            )
                            == source
                        )
                with pytest.raises(IdentitySchemaError, match="has not completed"):
                    async with deployment.admitted_runtime(harness.container):
                        pytest.fail("A stopped release was admitted during migration")

            async with engine.connect() as connection:
                assert await deployment.completed_operation(connection, RELEASE)

    with _ordinary_database() as url:
        asyncio.run(scenario(url))


@pytest.mark.integration
def test_legacy_adoption_rejects_live_runtime_and_keeps_history(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    legacy = "0.1.0-alpha.2"

    async def scenario(url: str) -> None:
        namespace = "install_test_" + uuid4().hex
        async with identity_harness(url, namespace) as harness:
            engine = harness.database.engine
            async with engine.begin() as connection:
                await connection.execute(CreateSchema(namespace))
            await (await migrator(harness)).migrate(legacy)
            original = await harness.bootstrap()

            runtime = await harness.container.get(RuntimeAdmission)
            await runtime.start()
            try:
                with pytest.raises(IdentitySchemaError, match="Stop all legacy"):
                    await deployment.run_transition(
                        harness.container, RELEASE, local_refresh=True
                    )
                async with engine.connect() as connection:
                    assert (
                        await connection.scalar(
                            text("SELECT to_regnamespace('mp_crm_deployment')")
                        )
                        is None
                    )
            finally:
                await runtime.close()

            # A new container represents the installation process after the v0
            # runtime leaves. A lost or closed runtime cannot be made an installer.
            async with identity_harness(url, namespace) as installer:
                with pytest.raises(
                    IdentitySchemaError, match=r"alpha\.1/alpha\.2 ownership"
                ):
                    await deployment.run_transition(installer.container, RELEASE)
                monkeypatch.setenv("MP_CRM_LEGACY_ADOPTION", "1")
                await deployment.run_transition(installer.container, RELEASE)
                assert (await installer.bootstrap()).id == original.id
                async with installer.database.engine.connect() as connection:
                    assert await deployment.completed_operation(connection, RELEASE)
                    versions = await connection.scalars(
                        text("SELECT version FROM mp_deployment_release")
                    )
                    assert set(versions) == {legacy, RELEASE}

    with _ordinary_database() as url:
        asyncio.run(scenario(url))


@pytest.mark.integration
def test_skipped_release_rolls_back_with_saved_sql_and_current_data(  # noqa: PLR0915 - share one actual multi-version instance.
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    middle, newest = "0.1.0-alpha.4", "0.1.0-alpha.5"
    base = deployment.image_catalog()
    deploy_root = tmp_path / "deploy"

    async def scenario(url: str) -> None:  # noqa: PLR0915 - multiple transitions on one database.
        namespace = "install_test_" + uuid4().hex
        async with identity_harness(url, namespace) as harness:
            engine = harness.database.engine
            async with engine.begin() as connection:
                await connection.execute(CreateSchema(namespace))
            await deployment.run_transition(
                harness.container, RELEASE, deploy_root=deploy_root
            )
            original = await harness.bootstrap()
            async with engine.connect() as connection:
                hashes = service_hashes(await connection.run_sync(storage_contract))
                initial_factory = await read_factory_digest(connection)
            shape = {
                "factory": initial_factory,
                "service": hashes,
            }

            def edge(
                source: str, target: str, forward: str, reverse: str
            ) -> dict[str, object]:
                return {
                    "from": source,
                    "to": target,
                    "before": shape,
                    "after": shape,
                    "forward": {"checks": [], "statements": [forward]},
                    "reverse": {"checks": [], "statements": [reverse]},
                }

            async def fail_if_drafts_are_published(
                _self: ConfigurationAdministration,
                *,
                upgrade: bool = False,  # noqa: ARG001 - replacement keeps the public signature.
            ) -> dict[str, object]:
                pytest.fail(
                    "Version transitions must not publish unapplied editor files"
                )

            monkeypatch.setattr(
                ConfigurationAdministration,
                "load_on_start",
                fail_if_drafts_are_published,
            )
            mid_edge = edge(
                RELEASE,
                middle,
                "CREATE TABLE IF NOT EXISTS mp_transition_example (value integer)",
                "SELECT true",
            )
            upper_edge = edge(
                middle,
                newest,
                "CREATE INDEX IF NOT EXISTS mp_transition_example_value "
                "ON mp_transition_example (value)",
                "DROP INDEX IF EXISTS mp_transition_example_value",
            )
            candidate = Catalog.model_validate_json(
                json.dumps(
                    {
                        "format": 1,
                        "rollback_floor": RELEASE,
                        "transitions": [mid_edge, upper_edge],
                    }
                )
            )
            monkeypatch.setattr(deployment, "image_catalog", lambda: candidate)
            await deployment.run_transition(
                harness.container, newest, deploy_root=deploy_root
            )
            async with engine.begin() as connection:
                await connection.execute(
                    text("INSERT INTO mp_transition_example VALUES (42)")
                )
            member = await harness.bootstrap()
            assert member.id == original.id
            assert account_email(member) == account_email(original)

            # The intermediate image ships only the lower edge. Its reverse SQL
            # for the newer version must come from persisted, authenticated bytes.
            historical = Catalog.model_validate_json(
                json.dumps(
                    {
                        "format": 1,
                        "rollback_floor": RELEASE,
                        "transitions": [mid_edge],
                    }
                )
            )
            monkeypatch.setattr(deployment, "image_catalog", lambda: historical)
            payload = (
                deploy_root / "packages" / (candidate.transitions[1].checksum + ".json")
            )
            raw = payload.read_bytes()
            payload.write_text("damaged")
            with pytest.raises(IdentitySchemaError, match="checksum"):
                await deployment.run_transition(
                    harness.container, middle, deploy_root=deploy_root
                )
            payload.write_bytes(raw)
            await deployment.run_transition(
                harness.container, middle, deploy_root=deploy_root
            )
            async with engine.connect() as connection:
                assert await deployment.completed_operation(connection, middle)
                assert (
                    await connection.scalars(
                        text("SELECT value FROM mp_transition_example")
                    )
                ).all() == [42]
                assert (
                    await connection.scalar(
                        text("SELECT to_regclass('mp_transition_example_value')")
                    )
                    is None
                )
            assert (await harness.bootstrap()).id == original.id
            monkeypatch.setattr(deployment, "image_catalog", lambda: base)
            await deployment.run_transition(
                harness.container, RELEASE, deploy_root=deploy_root
            )
            async with engine.connect() as connection:
                assert await deployment.completed_operation(connection, RELEASE)
                assert (
                    await connection.scalars(
                        text("SELECT value FROM mp_transition_example")
                    )
                ).all() == [42]

            later = "0.1.0-alpha.6"
            boundary = Catalog.model_validate_json(
                json.dumps(
                    {
                        "format": 1,
                        "rollback_floor": middle,
                        "transitions": [
                            mid_edge,
                            upper_edge,
                            edge(newest, later, "SELECT true", "SELECT true"),
                        ],
                    }
                )
            )
            monkeypatch.setattr(deployment, "image_catalog", lambda: candidate)
            await deployment.run_transition(
                harness.container, newest, deploy_root=deploy_root
            )
            with monkeypatch.context() as interrupted:
                interrupted.setattr(deployment, "image_catalog", lambda: boundary)
                interrupted.setattr(
                    deployment,
                    "_apply_packages",
                    AsyncMock(side_effect=RuntimeError("Stopped before migration")),
                )
                with pytest.raises(RuntimeError, match="Stopped before migration"):
                    await deployment.run_transition(
                        harness.container, later, deploy_root=deploy_root
                    )
            # Abandoning a prepared-only target leaves the original rollback floor.
            await deployment.run_transition(
                harness.container, newest, deploy_root=deploy_root
            )
            monkeypatch.setattr(deployment, "image_catalog", lambda: base)
            await deployment.run_transition(
                harness.container, RELEASE, deploy_root=deploy_root
            )

            monkeypatch.setattr(deployment, "image_catalog", lambda: boundary)
            await deployment.run_transition(
                harness.container, later, deploy_root=deploy_root
            )
            monkeypatch.setattr(deployment, "image_catalog", lambda: historical)
            await deployment.run_transition(
                harness.container, middle, deploy_root=deploy_root
            )
            monkeypatch.setattr(deployment, "image_catalog", lambda: base)
            with pytest.raises(
                IdentitySchemaError,
                match=r"minimum supported target is 0\.1\.0-alpha\.4",
            ):
                await deployment.run_transition(
                    harness.container, RELEASE, deploy_root=deploy_root
                )

    with _ordinary_database() as url:
        asyncio.run(scenario(url))
