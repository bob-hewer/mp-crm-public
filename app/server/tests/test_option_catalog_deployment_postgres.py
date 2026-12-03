"""Deployment rejects unsupported configuration storage without adopting it."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest
from sqlalchemy import select, text, update

from mp_crm.core.configuration.errors import ConfigurationUnavailableError
from mp_crm.core.identity.errors import IdentitySchemaError
from mp_crm.orm.configuration.tables import REVISION, marker, resources
from mp_crm.orm.deployment import storage_contract
from mp_crm.orm.deployment_state import release_contract
from tests.test_deployment_postgres import migrator
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
VERSION = "0.1.0-alpha.1"


@pytest.mark.parametrize(
    ("change", "revision"),
    [
        ("DROP COLUMN catalogs_json", 1),
        ("ADD COLUMN unexpected_value TEXT", REVISION),
    ],
)
def test_configuration_drift_preserves_storage_and_installed_receipt(
    change: str, revision: int
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        migration = await migrator(harness)
        await migration.migrate(VERSION)
        await harness.bootstrap()
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                text(f"ALTER TABLE mp_configuration_resource {change}")
            )
            await connection.execute(update(marker).values(revision=revision))
            await connection.execute(
                update(resources).values(
                    navigation_json="[]",
                    translations_json='{"en":{}}',
                    source_digest="a" * 64,
                )
            )
            physical = await connection.run_sync(storage_contract)
            receipt = await release_contract(connection, VERSION)

        for operation in (migration.plan, migration.migrate):
            with pytest.raises((ConfigurationUnavailableError, IdentitySchemaError)):
                await operation(VERSION)
            async with harness.database.engine.connect() as connection:
                assert await connection.run_sync(storage_contract) == physical
                assert await connection.scalar(select(marker.c.revision)) == revision
                assert (
                    await connection.scalar(select(resources.c.translations_json))
                    == '{"en":{}}'
                )
                assert (
                    await connection.scalar(select(resources.c.source_digest))
                    == "a" * 64
                )
                assert await release_contract(connection, VERSION) == receipt
        assert await harness.counts() == (1, 1)

    run_identity_scenario(scenario, timeout=60)
