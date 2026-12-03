"""Relation editor guards acquire bounded, ordered batches without weakening fences."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest
from sqlalchemy import event

from mp_crm.core.contracts import IUnitOfWork
from mp_crm.records.errors import VersionConflictError
from mp_crm.records.field_editing import (
    OCCUPIED,
    FieldAddress,
    FieldEditor,
    IFieldEditingRepository,
    RecordEditGate,
)
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from sqlalchemy.engine import Connection

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


@pytest.mark.parametrize("count", [1, 100, 1000])
def test_editor_guard_batches_all_addresses_and_preserves_priority(count: int) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        repository = await harness.container.get(IFieldEditingRepository)
        gate = RecordEditGate(repository)
        uow = await harness.container.get(IUnitOfWork)
        addresses = tuple(FieldAddress("Item", uuid4(), "links") for _ in range(count))
        statements: list[str] = []

        def capture(
            _connection: Connection,
            _cursor: object,
            statement: str,
            _parameters: object,
            _context: object,
            _many: bool,  # noqa: FBT001 - SQLAlchemy event
        ) -> None:
            if "mp_field_editing" in statement:
                statements.append(statement)

        async def check() -> None:
            assert len(await gate.check_many(None, addresses + addresses[:1])) == count

        engine = harness.database.engine.sync_engine
        event.listen(engine, "before_cursor_execute", capture)
        try:
            await uow.execute(check)
        finally:
            event.remove(engine, "before_cursor_execute", capture)
        assert len(statements) == 2 * ((count + 99) // 100)
        assert all("ORDER BY address" in statement for statement in statements)

        async def occupy() -> None:
            state = await repository.lock(addresses[-1])
            # A live exclusive editor is represented by an unexpired token.
            state.editors["owner"] = FieldEditor(
                uuid4(), "Owner", uuid4(), 1, datetime.now(UTC) + timedelta(minutes=5)
            )
            state.exclusive = "owner"
            await repository.save(addresses[-1], state, notify=False)

        await uow.execute(occupy)
        with pytest.raises(VersionConflictError, match=OCCUPIED):
            await uow.execute(check)

    run_identity_scenario(scenario)
