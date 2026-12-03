"""Registry query count stays independent of the number of registered objects."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest
from sqlalchemy import event

from mp_crm.records.registry import Registry
from tests.test_calculations_metadata import relation_documents
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
REGISTRY_READ_STATEMENTS = 3


def test_registry_loads_all_objects_with_three_statements() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await apply_test_definitions(harness, relation_documents())
        registry = await harness.container.get(Registry)
        statements: list[object] = []

        def capture(*args: object) -> None:
            statements.append(args[2])

        engine = harness.database.engine.sync_engine
        event.listen(engine, "before_cursor_execute", capture)
        try:
            async with harness.database.engine.connect() as connection:
                definitions = await registry.all(connection)
        finally:
            event.remove(engine, "before_cursor_execute", capture)
        assert {"User", "CalcProject", "CalcItem"} <= {row.key for row in definitions}
        # One shared metadata lock, one objects SELECT, one fields SELECT.
        assert len(statements) == REGISTRY_READ_STATEMENTS

    run_identity_scenario(scenario)
