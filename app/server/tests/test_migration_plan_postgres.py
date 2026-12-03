"""Planning uses real owner migrations but leaves the installed database intact."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest
from sqlalchemy import inspect, select, text
from sqlalchemy.schema import CreateSchema, DropSchema

from mp_crm.orm.deployment import RELEASES, storage_contract
from tests.test_deployment_postgres import migrator
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_plan_detects_missing_storage_and_rolls_back_real_migrations() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        schemas = await migrator(harness)
        assert await schemas.migrate("1.4.3")
        await harness.bootstrap()
        async with harness.database.engine.begin() as connection:
            await connection.execute(text("DROP TABLE mp_field_editing"))
            await connection.execute(
                text("ALTER TABLE mp_registry_object DROP COLUMN untitled_counter")
            )
            before = await connection.run_sync(storage_contract)
        plan = await schemas.plan("1.4.4")
        assert plan.mode == "upgrade"
        assert plan.installed_versions == ("1.4.3",)
        assert plan.created_tables == ("mp_field_editing",)
        assert plan.changed_tables == ("mp_registry_object",)
        assert not plan.removed_tables
        async with harness.database.engine.connect() as connection:
            assert await connection.run_sync(storage_contract) == before
            assert list(
                (await connection.execute(select(RELEASES.c.version))).scalars()
            ) == ["1.4.3"]
        assert await schemas.migrate("1.4.4")
        assert await harness.counts() == (1, 1)
        repeat = await schemas.plan("1.4.4")
        assert repeat.mode == "reinstall"
        assert not repeat.created_tables
        assert not repeat.changed_tables

    run_identity_scenario(scenario, timeout=60)


def test_clean_plan_leaves_no_service_tables() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        # The harness supplies a disposable schema. Empty it without touching others.
        async with harness.database.engine.begin() as connection:
            namespace = await connection.scalar(text("SELECT current_schema()"))
            assert isinstance(namespace, str)
            assert namespace.startswith("identity_test_")
            await connection.execute(DropSchema(namespace, cascade=True))
            await connection.execute(CreateSchema(namespace))
        schemas = await migrator(harness)
        plan = await schemas.plan("1.4.4")
        assert plan.mode == "clean-install"
        assert "mp_field_editing" in plan.created_tables
        assert "mp_deployment_release" in plan.created_tables
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.run_sync(lambda sync: inspect(sync).get_table_names())
                == []
            )
        assert await schemas.migrate("1.4.4")
        assert await harness.counts() == (0, 0)

    run_identity_scenario(scenario, timeout=60)
