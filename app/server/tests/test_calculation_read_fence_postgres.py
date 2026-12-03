"""Coarse business snapshots survive removal of blanket calculation mutexes."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING

import pytest

from mp_crm.core.contracts import IUnitOfWork
from mp_crm.presentation.kanban_commands import KanbanCommands
from mp_crm.presentation.kanban_order import Placement
from mp_crm.presentation.kanban_queries import KanbanQueries
from mp_crm.presentation.requests import KanbanMove, KanbanPageQuery
from mp_crm.records.operation_scope import record_operation
from mp_crm.records.writer import RecordWriter
from tests.presentation_support import ENTITY, apply, create
from tests.replay_support import replay_key
from tests.test_identity_postgres import run_identity_scenario
from tests.value_assertions import integer_value

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


@pytest.mark.parametrize("mutation", ["reorder", "archive"])
def test_plain_board_snapshot_allows_identity_only_mutations(mutation: str) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply(harness)
        first = await create(harness, admin.id, "First")
        second = await create(harness, admin.id, "Second")
        queries = await harness.container.get(KanbanQueries)
        commands = await harness.container.get(KanbanCommands)
        writer = await harness.container.get(RecordWriter)
        uow = await harness.container.get(IUnitOfWork)
        initial = await queries.cards(admin.id, ENTITY, KanbanPageQuery("todo"))
        entered, release = asyncio.Event(), asyncio.Event()

        async def hold() -> None:
            async def operation() -> None:
                before = await queries.cards(admin.id, ENTITY, KanbanPageQuery("todo"))
                entered.set()
                await release.wait()
                after = await queries.cards(admin.id, ENTITY, KanbanPageQuery("todo"))
                assert before == after

            with record_operation(frozenset({ENTITY})):
                await uow.execute(operation, read=True)

        async def mutate() -> None:
            with record_operation(frozenset({ENTITY})):
                if mutation == "archive":
                    await writer.archive(ENTITY, second.id, second.version)
                else:
                    await commands.move(
                        admin.id,
                        ENTITY,
                        KanbanMove(
                            second.id,
                            second.version,
                            second.model_revision,
                            integer_value(initial["boardRevision"]),
                            "todo",
                            Placement("before", first.id),
                            replay_key("coarse-snapshot-reorder"),
                        ),
                    )

        held = asyncio.create_task(hold())
        changed: asyncio.Task[None] | None = None
        try:
            await asyncio.wait_for(entered.wait(), timeout=5)
            changed = asyncio.create_task(mutate())
            await asyncio.wait_for(asyncio.shield(changed), timeout=3)
        finally:
            release.set()
            try:
                await held
            finally:
                if changed is not None:
                    await changed
        current = await queries.cards(admin.id, ENTITY, KanbanPageQuery("todo"))
        assert current != initial
        if mutation == "reorder":
            assert (
                integer_value(current["boardRevision"])
                == integer_value(initial["boardRevision"]) + 1
            )

    run_identity_scenario(scenario)
