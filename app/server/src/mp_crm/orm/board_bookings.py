"""Configured board resources and ownership of an automatically created session."""

from uuid import UUID

from sqlalchemy import delete, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from mp_crm.records.storage import board_booking_sessions, task_boards
from mp_crm.records.task_boards import TaskBoard


async def board_resources(session: AsyncSession, board_id: object) -> tuple[UUID, ...]:
    if not board_id:
        return ()
    value = await session.scalar(
        select(task_boards.c.definition).where(task_boards.c.id == UUID(str(board_id)))
    )
    return TaskBoard.model_validate(value).auto_resource_ids if value else ()


async def managed_session(session: AsyncSession, task: UUID) -> UUID | None:
    return await session.scalar(
        select(board_booking_sessions.c.booking_id).where(
            board_booking_sessions.c.task_id == task
        )
    )


async def managed_sessions(session: AsyncSession, tasks: set[UUID]) -> dict[UUID, UUID]:
    if not tasks:
        return {}
    result = await session.execute(
        select(
            board_booking_sessions.c.task_id, board_booking_sessions.c.booking_id
        ).where(board_booking_sessions.c.task_id.in_(tasks))
    )
    return dict(iter(result.tuples()))


async def remember_session(
    session: AsyncSession, task: UUID, booking: UUID | None
) -> None:
    if booking is None:
        await session.execute(
            delete(board_booking_sessions).where(
                board_booking_sessions.c.task_id == task
            )
        )
    else:
        await session.execute(
            insert(board_booking_sessions)
            .values(task_id=task, booking_id=booking)
            .on_conflict_do_update(
                index_elements=[board_booking_sessions.c.task_id],
                set_={"booking_id": booking},
            )
        )
