"""Store personal reminder rules in the record command transaction."""

from uuid import UUID

from pydantic import TypeAdapter
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.engine import RowMapping

from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.storage import task_reminders as reminders
from mp_crm.records.task_reminders import ReminderRules, TaskReminders

_RULES: TypeAdapter[ReminderRules] = TypeAdapter(ReminderRules)


class TaskReminderRepository:
    def __init__(self, uow: SqlAlchemyUnitOfWork) -> None:
        self._uow = uow

    async def get(self, task_id: UUID, recipient: UUID) -> TaskReminders | None:
        row = (
            (
                await self._uow.session.execute(
                    select(reminders).where(
                        reminders.c.task_id == task_id,
                        reminders.c.recipient == recipient,
                    )
                )
            )
            .mappings()
            .one_or_none()
        )
        return _decode(row) if row is not None else None

    async def for_task(self, task_id: UUID) -> tuple[TaskReminders, ...]:
        rows = (
            await self._uow.session.execute(
                select(reminders).where(
                    reminders.c.task_id == task_id,
                )
            )
        ).mappings()
        return tuple(_decode(row) for row in rows)

    async def save(self, schedule: TaskReminders) -> None:
        values = {
            "revision": schedule.revision,
            "rules": _RULES.dump_python(schedule.rules, mode="json", by_alias=True),
        }
        await self._uow.session.execute(
            insert(reminders)
            .values(
                task_id=schedule.task_id,
                recipient=schedule.recipient,
                **values,
            )
            .on_conflict_do_update(
                index_elements=[reminders.c.task_id, reminders.c.recipient], set_=values
            )
        )


def _decode(row: RowMapping) -> TaskReminders:
    return TaskReminders(
        row["task_id"],
        row["recipient"],
        row["revision"],
        _RULES.validate_python(row["rules"]),
    )
