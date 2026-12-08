"""The first managed deployment retains its gate across interrupted work."""

import asyncio
import os
from collections.abc import Generator
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

import psycopg
import pytest
from psycopg import sql
from sqlalchemy import text
from sqlalchemy.engine import make_url
from sqlalchemy.schema import CreateSchema

from mp_crm.bootstrap import deployment_lifecycle as deployment
from mp_crm.bootstrap.execution_runtime import prepared_execution
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.identity.errors import IdentitySchemaError
from mp_crm.orm.execution.runtime_admission import RuntimeAdmission
from tests.identity_database import owned_database
from tests.test_deployment_postgres import migrator
from tests.test_identity_postgres import identity_harness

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
def test_install_rejects_privileged_database_owner_before_any_change() -> None:
    async def scenario(url: str) -> None:
        namespace = "install_test_" + uuid4().hex
        async with identity_harness(url, namespace) as harness:
            engine = harness.database.engine
            async with engine.begin() as connection:
                await connection.execute(CreateSchema(namespace))
            with pytest.raises(IdentitySchemaError, match="ordinary PostgreSQL login"):
                await deployment.run_transition(harness.container, RELEASE)
            async with engine.connect() as connection:
                assert (
                    await connection.scalar(
                        text("SELECT to_regnamespace('mp_crm_deployment')")
                    )
                    is None
                )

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

            with pytest.raises(IdentitySchemaError, match="No supported rollback"):
                await deployment.run_transition(harness.container, "0.1.0-alpha.2")
            async with engine.connect() as connection:
                assert (
                    await deployment.completed_operation(connection, RELEASE)
                    == operation
                )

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
def test_legacy_adoption_rejects_live_runtime_and_keeps_history() -> None:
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
                    IdentitySchemaError, match="development ownership handoff"
                ):
                    await deployment.run_transition(installer.container, RELEASE)
                await deployment.run_transition(
                    installer.container, RELEASE, local_refresh=True
                )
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
def test_identical_registered_release_receipts_allow_reversible_switch() -> None:
    newer = "0.1.0-alpha.4"

    async def scenario(url: str) -> None:
        namespace = "install_test_" + uuid4().hex
        async with identity_harness(url, namespace) as harness:
            engine = harness.database.engine
            async with engine.begin() as connection:
                await connection.execute(CreateSchema(namespace))
            await deployment.run_transition(harness.container, RELEASE)
            original = await harness.bootstrap()

            # A future installer can register an identical storage receipt and
            # open its own admission. The older image reads these real receipts.
            await (await migrator(harness)).migrate(newer)
            async with engine.begin() as connection:
                await connection.execute(
                    text("UPDATE mp_crm_deployment.operation SET target=:target"),
                    {"target": newer},
                )

            for target in (RELEASE, newer):
                assert not (await deployment.run_transition(harness.container, target))[
                    "migrated"
                ]
                async with engine.connect() as connection:
                    assert await deployment.completed_operation(connection, target)
                assert (await harness.bootstrap()).id == original.id

            async with engine.begin() as connection:
                await connection.execute(
                    text(
                        "ALTER TABLE mp_initial_setup "
                        "DROP CONSTRAINT ck_initial_setup_singleton"
                    )
                )
            with pytest.raises(IdentitySchemaError, match="service tables"):
                await deployment.run_transition(harness.container, RELEASE)
            async with engine.connect() as connection:
                assert await deployment.completed_operation(connection, newer)

    with _ordinary_database() as url:
        asyncio.run(scenario(url))
