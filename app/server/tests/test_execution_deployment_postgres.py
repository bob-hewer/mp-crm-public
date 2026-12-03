"""Deployment verifies the baseline execution owner before recording a release."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest
from sqlalchemy import select, text, update

from mp_crm.core.execution.errors import ExecutionSchemaError
from mp_crm.orm.deployment import storage_contract
from mp_crm.orm.deployment_state import release_contract
from mp_crm.orm.execution.tables import SCHEMA_REVISION, marker
from tests.test_deployment_postgres import migrator
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
VERSION = "0.1.0-alpha.1"


@pytest.mark.parametrize(
    ("unexpected_sql", "revision"),
    [
        (
            "ALTER TABLE mp_execution_runtime ADD COLUMN unexpected text",
            SCHEMA_REVISION,
        ),
        ("ALTER TABLE mp_execution_runtime DROP COLUMN worker_ready_at", 8),
    ],
)
def test_execution_owner_drift_does_not_change_storage_or_release_receipt(
    unexpected_sql: str, revision: int
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        migration = await migrator(harness)
        await migration.migrate(VERSION)
        async with harness.database.engine.begin() as connection:
            receipt = await release_contract(connection, VERSION)
            await connection.execute(text(unexpected_sql))
            await connection.execute(update(marker).values(revision=revision))
            unexpected = await connection.run_sync(storage_contract)
        for operation in (migration.plan, migration.migrate):
            with pytest.raises(ExecutionSchemaError):
                await operation(VERSION)
            async with harness.database.engine.connect() as connection:
                assert await connection.run_sync(storage_contract) == unexpected
                assert await connection.scalar(select(marker.c.revision)) == revision
                assert await release_contract(connection, VERSION) == receipt

    run_identity_scenario(scenario, timeout=60)
