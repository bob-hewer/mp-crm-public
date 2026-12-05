"""The execution history owner rejects contract drift on a deployed release."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest
from sqlalchemy import text

from mp_crm.core.execution.errors import ExecutionSchemaError
from mp_crm.core.identity.errors import IdentitySchemaError
from mp_crm.orm.deployment import storage_contract
from mp_crm.orm.deployment_state import release_contract
from mp_crm.records.errors import DefinitionError
from tests.test_deployment_postgres import migrator
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
VERSION = "0.1.0-alpha.1"


@pytest.mark.parametrize(
    "drift",
    [
        "ALTER TABLE mp_durable_job ADD COLUMN unexpected_history text",
        "CREATE INDEX unexpected_run_history ON mp_workflow_run(revision)",
        (
            "ALTER TABLE mp_workflow_run ADD CONSTRAINT unexpected_run_check "
            "CHECK (revision < 1000000)"
        ),
    ],
)
def test_history_owner_rejects_unknown_drift_without_changing_receipts(
    drift: str,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        migration = await migrator(harness)
        await migration.migrate(VERSION)
        async with harness.database.engine.begin() as connection:
            receipt = await release_contract(connection, VERSION)
            await connection.execute(text(drift))
            unknown = await connection.run_sync(storage_contract)
        for operation in (migration.plan, migration.migrate):
            with pytest.raises(
                (IdentitySchemaError, ExecutionSchemaError, DefinitionError)
            ):
                await operation(VERSION)
            async with harness.database.engine.connect() as connection:
                assert await connection.run_sync(storage_contract) == unknown
                assert await release_contract(connection, VERSION) == receipt

    run_identity_scenario(scenario, timeout=60)
