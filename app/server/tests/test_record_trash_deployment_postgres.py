"""Public index migrations preserve archived records and reject schema drift."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest
from sqlalchemy import event, select, text, update

from mp_crm.core.identity.errors import IdentitySchemaError
from mp_crm.orm.deployment import storage_contract
from mp_crm.orm.deployment_state import (
    CONTRACTS,
    owner_service_contract,
    release_contract,
)
from mp_crm.records.storage import identity_table
from tests.execution_support import ExpectedRollbackError, setup
from tests.test_deployment_postgres import migrator
from tests.test_identity_postgres import run_identity_scenario
from tests.test_record_trash_postgres import OLD_ARCHIVE_DATE, set_trash_date

if TYPE_CHECKING:
    from sqlalchemy import Connection
    from sqlalchemy.engine.interfaces import DBAPICursor, ExecutionContext

    from mp_crm.orm.deployment import DeploymentSchema
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
VERSION = "0.1.0-alpha.1"


async def public_install(
    harness: IdentityHarness,
) -> tuple[DeploymentSchema, dict[str, str]]:
    migration = await migrator(harness)
    await migration.migrate(VERSION)
    _, row = await setup(harness)
    await set_trash_date(harness, row.id, OLD_ARCHIVE_DATE)
    async with harness.database.engine.begin() as connection:
        await connection.execute(
            text("DROP INDEX ix_record_identity_generated_fill_order")
        )
        original = await connection.run_sync(storage_contract)
        await connection.execute(
            update(CONTRACTS)
            .where(CONTRACTS.c.version == VERSION)
            .values(service_contract=owner_service_contract(original))
        )
    return migration, original


def test_index_reconciliation_preserves_archive_timestamp() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        migration, original = await public_install(harness)
        plan = await migration.plan(VERSION)
        assert plan.changed_tables == ("record_identity",)
        async with harness.database.engine.connect() as connection:
            assert await connection.run_sync(storage_contract) == original
        assert await migration.migrate(VERSION) is False
        async with harness.database.engine.connect() as connection:
            upgraded = await connection.run_sync(storage_contract)
            assert upgraded["record_identity"] != original["record_identity"]
            assert set(upgraded) == set(original)
            assert (
                await connection.scalar(
                    select(identity_table.c.deleted_at).where(
                        identity_table.c.deleted_at.is_not(None)
                    )
                )
                == OLD_ARCHIVE_DATE
            )
            assert (
                await release_contract(connection, VERSION)
            ).service_contract == owner_service_contract(original)
        for _ in range(2):
            assert not (await migration.plan(VERSION)).changed_tables
            assert await migration.migrate(VERSION) is False
        with pytest.raises(IdentitySchemaError, match="service tables"):
            await migration.rollback(VERSION, plan=True)
        async with harness.database.engine.connect() as connection:
            assert await connection.run_sync(storage_contract) == upgraded

    run_identity_scenario(scenario, timeout=60)


@pytest.mark.parametrize(
    "drift",
    [
        "ALTER TABLE record_identity ADD COLUMN unexpected_value text",
        (
            "ALTER TABLE record_identity ADD CONSTRAINT unexpected_record_check "
            "CHECK (version < 1000000)"
        ),
        "CREATE INDEX unexpected_identity_index ON record_identity(version)",
    ],
)
def test_unknown_record_owner_drift_rejects_full_upgrade_without_receipt_changes(
    drift: str,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        migration, original = await public_install(harness)
        async with harness.database.engine.begin() as connection:
            await connection.execute(text(drift))
            unknown = await connection.run_sync(storage_contract)
        for operation in (migration.plan, migration.migrate):
            with pytest.raises(IdentitySchemaError, match="service tables"):
                await operation(VERSION)
            async with harness.database.engine.connect() as connection:
                assert await connection.run_sync(storage_contract) == unknown
                assert (
                    await release_contract(connection, VERSION)
                ).service_contract == owner_service_contract(original)

    run_identity_scenario(scenario, timeout=60)


def test_failure_after_index_creation_rolls_back_real_installer_transaction() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        migration, original = await public_install(harness)

        def fail_after_index(
            _connection: Connection,
            _cursor: DBAPICursor,
            statement: str,
            _parameters: object,
            _context: ExecutionContext,
            _executemany: object,
        ) -> None:
            if statement.startswith(
                "CREATE INDEX ix_record_identity_generated_fill_order"
            ):
                raise ExpectedRollbackError

        event.listen(
            harness.database.engine.sync_engine,
            "after_cursor_execute",
            fail_after_index,
        )
        try:
            with pytest.raises(ExpectedRollbackError):
                await migration.migrate(VERSION)
        finally:
            event.remove(
                harness.database.engine.sync_engine,
                "after_cursor_execute",
                fail_after_index,
            )
        async with harness.database.engine.connect() as connection:
            assert await connection.run_sync(storage_contract) == original
            assert (
                await connection.scalar(
                    select(identity_table.c.deleted_at).where(
                        identity_table.c.deleted_at.is_not(None)
                    )
                )
                == OLD_ARCHIVE_DATE
            )
            assert (
                await release_contract(connection, VERSION)
            ).service_contract == owner_service_contract(original)
        assert await migration.migrate(VERSION) is False

    run_identity_scenario(scenario, timeout=60)
