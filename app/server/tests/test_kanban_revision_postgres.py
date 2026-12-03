"""Board reads do not acquire a mutation row lock, including cold boards."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING

import pytest
from sqlalchemy import event, select, text

from mp_crm.orm.presentation.tables import boards
from mp_crm.presentation.kanban_commands import KanbanCommands
from mp_crm.presentation.kanban_order import Placement
from mp_crm.presentation.kanban_queries import KanbanQueries
from mp_crm.presentation.requests import KanbanMove, KanbanPageQuery
from tests.presentation_support import ENTITY, apply, create
from tests.replay_support import replay_key
from tests.test_identity_postgres import run_identity_scenario
from tests.value_assertions import array_value

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
READ_COUNT = 2
MOVED_REVISION = 2


def test_cold_and_warm_read_have_no_revision_writes_or_row_lock() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply(harness)
        row = await create(harness, admin.id, "First")
        queries = await harness.container.get(KanbanQueries)
        commands = await harness.container.get(KanbanCommands)
        statements: list[str] = []

        def capture(*args: object) -> None:
            statement = str(args[2])
            if boards.name in statement:
                statements.append(statement)

        engine = harness.database.engine.sync_engine
        event.listen(engine, "before_cursor_execute", capture)
        try:
            for expected in (1, 2):
                statements.clear()
                async with asyncio.timeout(5):
                    pages = await asyncio.gather(
                        queries.cards(admin.id, ENTITY, KanbanPageQuery("todo")),
                        queries.cards(admin.id, ENTITY, KanbanPageQuery("done")),
                    )
                assert all(page["boardRevision"] == expected for page in pages)
                assert len(statements) == READ_COUNT
                assert all(sql.lstrip().startswith("SELECT") for sql in statements)
                assert all("FOR UPDATE" not in sql for sql in statements)
                if expected == 1:
                    async with harness.database.engine.connect() as connection:
                        assert (
                            await connection.execute(select(boards))
                        ).first() is None
                    moved = await commands.move(
                        admin.id,
                        ENTITY,
                        KanbanMove(
                            row.id,
                            row.version,
                            row.model_revision,
                            1,
                            "done",
                            Placement(),
                            replay_key("initialize-board"),
                        ),
                    )
                    assert moved["boardRevision"] == MOVED_REVISION
        finally:
            event.remove(engine, "before_cursor_execute", capture)
        # Hold the actual mutation row lock on an independent connection. Reads
        # must complete while it remains held, not after a lock timeout/release.
        async with harness.database.engine.begin() as holder:
            await holder.execute(select(boards).with_for_update())
            async with asyncio.timeout(5):
                pages = await asyncio.gather(
                    queries.cards(admin.id, ENTITY, KanbanPageQuery("todo")),
                    queries.cards(admin.id, ENTITY, KanbanPageQuery("done")),
                )
            assert all(page["boardRevision"] == MOVED_REVISION for page in pages)
            assert pages[0]["items"] == []
            assert len(array_value(pages[1]["items"])) == 1
            blocked = await holder.scalar(
                text(
                    "SELECT count(*) FROM pg_stat_activity "
                    "WHERE datname=current_database() AND wait_event_type='Lock' "
                    "AND query LIKE '%mp_kanban_board%'"
                )
            )
            assert blocked == 0

    run_identity_scenario(scenario)
