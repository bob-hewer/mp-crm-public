from __future__ import annotations

import hashlib
from typing import TYPE_CHECKING

import pytest
from sqlalchemy import MetaData, Table, inspect, select
from sqlalchemy.schema import DropSequence, DropTable

from mp_crm.bootstrap.data_cli import build_parser, run
from mp_crm.orm.workflows.tables import METADATA, name_sequence
from tests.execution_support import setup
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from sqlalchemy import Connection

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def _snapshot(connection: Connection) -> dict[str, str]:
    result: dict[str, str] = {}
    for name in inspect(connection).get_table_names():
        if name in METADATA.tables:
            continue
        table = Table(name, MetaData(), autoload_with=connection)
        rows = sorted(repr(tuple(row)) for row in connection.execute(select(table)))
        result[name] = hashlib.sha256(repr(rows).encode()).hexdigest()
    return result


def test_workflow_cli_upgrade_preserves_every_other_table() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await setup(harness)
        async with harness.database.engine.begin() as connection:
            for table in reversed(METADATA.sorted_tables):
                await connection.execute(DropTable(table))
            await connection.execute(DropSequence(name_sequence))
            # The immutable version guard function outlives its dropped table.
            await connection.exec_driver_sql(
                "DROP FUNCTION mp_workflow_version_immutable()"
            )
            before = await connection.run_sync(_snapshot)
        arguments = build_parser().parse_args(["schema", "workflow-apply"])
        assert await run(arguments, harness.container) == {
            "executionCreated": False,
            "workflowCreated": True,
        }
        assert await run(arguments, harness.container) == {
            "executionCreated": False,
            "workflowCreated": False,
        }
        async with harness.database.engine.connect() as connection:
            assert await connection.run_sync(_snapshot) == before

    run_identity_scenario(scenario)
