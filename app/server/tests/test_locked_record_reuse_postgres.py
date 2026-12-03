"""Raw locked-row reuse is bounded by SQL writes and transaction ownership."""

from __future__ import annotations

from typing import TYPE_CHECKING, cast

import pytest
from sqlalchemy import event, text, update
from sqlalchemy.engine import Engine

from mp_crm.core.contracts import IUnitOfWork
from mp_crm.records.naming import physical_table_name
from mp_crm.records.registry import Registry
from mp_crm.records.repository import RecordRepository
from tests.execution_support import OBJECT, history, setup, update_payload
from tests.test_auth_postgres import login_client, run_http_scenario
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    import httpx
    from sqlalchemy.engine import Connection

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_scalar_http_patch_reads_root_once_and_keeps_journal_snapshots() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        _, record = await setup(harness)
        csrf, _ = await login_client(client)
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            table_name = physical_table_name(await registry.get(connection, OBJECT))
        reads: list[str] = []

        def capture(
            _connection: Connection,
            _cursor: object,
            statement: str,
            _parameters: object,
            _context: object,
            _many: bool,  # noqa: FBT001 - SQLAlchemy event
        ) -> None:
            if statement.startswith("SELECT") and table_name in statement:
                reads.append(statement)

        engine = Engine
        event.listen(engine, "before_cursor_execute", capture)
        try:
            response = await client.patch(
                f"/api/records/{OBJECT}/{record.id}",
                headers={"X-CSRF-Token": csrf},
                json={
                    key: value
                    for key, value in update_payload(record, "Changed").items()
                    if key not in {"objectKey", "recordId"}
                },
            )
        finally:
            event.remove(engine, "before_cursor_execute", capture)
        assert response.is_success, response.text
        assert response.json()["values"]["name"] == "Changed"
        assert response.json()["version"] == record.version + 1
        assert len(reads) == 1, reads
        changes = [
            item
            for item in await history(harness, record.id)
            if item["type"] == "record.update"
        ]
        assert len(changes) == 1
        details = cast("dict[str, dict[str, dict[str, object]]]", changes[0]["details"])
        assert details["before"]["values"]["name"] == "Initial"
        assert details["after"]["values"]["name"] == "Changed"

    run_http_scenario(scenario)


def test_locked_snapshots_do_not_survive_write_savepoint_or_outer_transaction() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        _, record = await setup(harness)
        records = await harness.container.get(RecordRepository)
        registry = await harness.container.get(Registry)
        uow = await harness.container.get(IUnitOfWork)

        async def operation() -> None:
            definition = await registry.get(records.session, OBJECT)
            first = await records.get(definition, record.id, lock=True)
            assert first is not None
            first.values["name"] = "Untrusted mutation"
            again = await records.get(definition, record.id, lock=True)
            assert again is not None
            assert again.values["name"] == "Initial"
            table = await registry.table(records.session, definition)
            savepoint = await records.session.begin_nested()
            await records.session.execute(
                update(table)
                .where(table.c.record_id == record.id)
                .values(name="Transient")
            )
            changed = await records.get(definition, record.id, lock=True)
            assert changed is not None
            assert changed.values["name"] == "Transient"
            await savepoint.rollback()
            restored = await records.get(definition, record.id, lock=True)
            assert restored is not None
            assert restored.values["name"] == "Initial"
            await records.session.execute(
                text(
                    'UPDATE "record_ExecutionItem" SET name=:name WHERE record_id=:id'
                ),
                {"name": "Text write", "id": record.id},
            )
            textual = await records.get(definition, record.id, lock=True)
            assert textual is not None
            assert textual.values["name"] == "Text write"
            await records.session.execute(
                update(table)
                .where(table.c.record_id == record.id)
                .values(name="Committed")
            )

        await uow.execute(operation)

        async def next_operation() -> None:
            definition = await registry.get(records.session, OBJECT)
            current = await records.get(definition, record.id, lock=True)
            assert current is not None
            assert current.values["name"] == "Committed"

        await uow.execute(next_operation)

    run_identity_scenario(scenario)
