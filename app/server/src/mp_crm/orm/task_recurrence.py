"""Persist task series cursors in the owning record/job transaction."""

from dataclasses import replace
from datetime import datetime
from uuid import UUID

from sqlalchemy import select, update
from sqlalchemy.engine import RowMapping
from sqlalchemy.sql.dml import Update

from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.errors import fail_conflict
from mp_crm.records.storage import task_repeat_occurrences as occurrences
from mp_crm.records.task_recurrence import (
    RepeatOccurrence,
    TaskRecurrence,
    task_repeat_rule,
)


class TaskRepeatRepository:
    def __init__(self, uow: SqlAlchemyUnitOfWork) -> None:
        self._uow = uow

    async def active(
        self, task_id: UUID, *, lock: bool = False
    ) -> RepeatOccurrence | None:
        statement = select(occurrences).where(
            occurrences.c.task_id == task_id, occurrences.c.active
        )
        if lock:
            statement = statement.with_for_update()
        row = (await self._uow.session.execute(statement)).mappings().one_or_none()
        return _decode(row) if row is not None else None

    async def insert(self, occurrence: RepeatOccurrence) -> None:
        rule = occurrence.rule.model_dump(mode="json", by_alias=True)
        task_repeat_rule(rule, occurrence.slot_at)
        await self._uow.session.execute(
            occurrences.insert().values(
                series_id=occurrence.series_id,
                position=occurrence.position,
                task_id=occurrence.task_id,
                actor_id=occurrence.actor_id,
                revision=occurrence.revision,
                rule=rule,
                anchor_at=occurrence.anchor_at,
                slot_at=occurrence.slot_at,
                active=True,
            )
        )

    async def replace_rule(
        self,
        previous: RepeatOccurrence,
        *,
        rule: TaskRecurrence,
        anchor: datetime | None,
        actor_id: UUID,
    ) -> RepeatOccurrence:
        payload = rule.model_dump(mode="json", by_alias=True)
        task_repeat_rule(payload, anchor)
        next_revision = previous.revision + 1
        changed = await self._uow.session.scalar(
            self._change(previous).values(
                actor_id=actor_id,
                rule=payload,
                revision=next_revision,
                anchor_at=anchor,
                slot_at=anchor,
            )
        )
        if changed is None:
            fail_conflict("The task repeat rule changed")
        return replace(
            previous,
            actor_id=actor_id,
            rule=rule,
            revision=next_revision,
            anchor_at=anchor,
            slot_at=anchor,
        )

    async def advance(
        self, previous: RepeatOccurrence, successor: UUID, slot_at: datetime | None
    ) -> RepeatOccurrence:
        # The caller creates successor and enqueues its next job in this same UoW.
        await self.retire(previous)
        current = replace(
            previous,
            position=previous.position + 1,
            revision=1,
            task_id=successor,
            slot_at=slot_at,
        )
        await self.insert(current)
        return current

    async def retire(self, occurrence: RepeatOccurrence) -> None:
        changed = await self._uow.session.scalar(
            self._change(occurrence).values(active=False)
        )
        if changed is None:
            fail_conflict("The task repeat cursor changed")

    @staticmethod
    def _change(occurrence: RepeatOccurrence) -> Update:
        return (
            update(occurrences)
            .where(
                occurrences.c.series_id == occurrence.series_id,
                occurrences.c.position == occurrence.position,
                occurrences.c.revision == occurrence.revision,
                occurrences.c.active,
            )
            .returning(occurrences.c.series_id)
        )


def _decode(row: RowMapping) -> RepeatOccurrence:
    return RepeatOccurrence(
        series_id=row["series_id"],
        position=row["position"],
        task_id=row["task_id"],
        actor_id=row["actor_id"],
        revision=row["revision"],
        rule=task_repeat_rule(row["rule"], row["slot_at"]),
        anchor_at=row["anchor_at"],
        slot_at=row["slot_at"],
    )
