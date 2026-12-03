"""Task repeat state retains source history and fences stale worker deliveries."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from typing import TYPE_CHECKING
from uuid import UUID, uuid4

import pytest
from sqlalchemy.exc import IntegrityError

from mp_crm.orm.task_recurrence import TaskRepeatRepository
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.errors import VersionConflictError
from mp_crm.records.task_recurrence import (
    CalendarRepeatRule,
    CompletionRepeatRule,
    RepeatOccurrence,
)
from tests.test_access_postgres import setup_access_scenario
from tests.test_auth_postgres import run_http_scenario
from tests.test_task_deadline_postgres import TaskTestRecords

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_repeat_cursor_edits_and_successors_are_fenced_transactionally() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        tasks = TaskTestRecords(client, case.admin_headers)
        first = UUID(await tasks.create("Task", name="Initial task"))
        second = UUID(await tasks.create("Task", name="Next task"))
        first_due = datetime(2027, 1, 8, 9, tzinfo=UTC)
        second_due = datetime(2027, 1, 9, 9, tzinfo=UTC)
        rule = CalendarRepeatRule(mode="scheduled", unit="day", timeZone="UTC")
        original = RepeatOccurrence(
            uuid4(), 1, first, case.admin_id, 1, rule, first_due, first_due
        )
        async with harness.container() as request:
            uow = await request.get(SqlAlchemyUnitOfWork)
            repo = TaskRepeatRepository(uow)
            await uow.execute(lambda: repo.insert(original))
            assert await uow.execute(lambda: repo.active(first), read=True) == original

            async def edit() -> RepeatOccurrence:
                return await repo.replace_rule(
                    original, rule=rule, anchor=first_due, actor_id=case.admin_id
                )

            edited = await uow.execute(edit)
            with pytest.raises(VersionConflictError):
                await uow.execute(lambda: repo.advance(original, second, second_due))

            # A failed insert rolls retirement back as part of the same operation.
            occupied = RepeatOccurrence(
                uuid4(),
                1,
                second,
                case.admin_id,
                1,
                CompletionRepeatRule(mode="after_completion", timeZone="UTC"),
                None,
                None,
            )
            await uow.execute(lambda: repo.insert(occupied))
            with pytest.raises(IntegrityError):
                await uow.execute(lambda: repo.advance(edited, second, second_due))
            assert await uow.execute(lambda: repo.active(first), read=True) == edited
            await uow.execute(lambda: repo.retire(occupied))

            async def concurrent_delivery() -> RepeatOccurrence:
                async with harness.container() as worker:
                    worker_uow = await worker.get(SqlAlchemyUnitOfWork)
                    worker_repo = TaskRepeatRepository(worker_uow)
                    return await worker_uow.execute(
                        lambda: worker_repo.advance(edited, second, second_due)
                    )

            deliveries = await asyncio.gather(
                concurrent_delivery(), concurrent_delivery(), return_exceptions=True
            )
            first_result, second_result = deliveries
            if isinstance(first_result, VersionConflictError):
                first_result, second_result = second_result, first_result
            assert isinstance(first_result, RepeatOccurrence)
            assert isinstance(second_result, VersionConflictError)
            successor = first_result
            assert successor.series_id == original.series_id
            assert successor.position == original.position + 1
            assert successor.anchor_at == first_due
            assert successor.slot_at == second_due
            assert await uow.execute(lambda: repo.active(first), read=True) is None
            assert (
                await uow.execute(lambda: repo.active(second), read=True) == successor
            )
            assert (await tasks.get("Task", str(first)))["id"] == str(first)

    run_http_scenario(scenario)
