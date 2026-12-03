"""Persistent one-to-one CRM task ownership and scoped schedule projections."""

from datetime import datetime
from typing import cast
from uuid import UUID

from sqlalchemy import func, insert, select

from mp_crm.orm import SqlAlchemyUnitOfWork
from mp_crm.orm.pipelines import history
from mp_crm.orm.transaction_info import set_transaction_info
from mp_crm.pipelines.store import PipelineStore
from mp_crm.presentation.entity_ui import entity_ui
from mp_crm.records.registry import Registry
from mp_crm.records.storage import crm_task_roots, identity_table
from mp_crm.relations.models import RecordReference

_PENDING = "crm_task_root_schedule_updates"


class CrmTaskRootRepository:
    def __init__(self, uow: SqlAlchemyUnitOfWork, registry: Registry) -> None:
        self.uow = uow
        self.registry = registry

    async def task_id(self, source: UUID) -> UUID | None:
        return await self.uow.session.scalar(
            select(crm_task_roots.c.task_id).where(crm_task_roots.c.record_id == source)
        )

    async def source(self, task: UUID) -> RecordReference | None:
        row = (
            await self.uow.session.execute(
                select(crm_task_roots.c.object_key, crm_task_roots.c.record_id).where(
                    crm_task_roots.c.task_id == task
                )
            )
        ).one_or_none()
        return RecordReference(row.object_key, row.record_id) if row else None

    async def bind(self, source: RecordReference, task: UUID) -> None:
        await self.uow.session.execute(
            insert(crm_task_roots).values(
                object_key=source.object_key, record_id=source.record_id, task_id=task
            )
        )

    async def active_owner(
        self, source: RecordReference, pipelines: PipelineStore
    ) -> bool:
        definition = await self.registry.get(self.uow.session, source.object_key)
        if not entity_ui(definition).tasks_enabled:
            return False
        _, config = await pipelines.get(source.object_key)
        if not config.enabled:
            return False
        table = self.registry.query_tables(self.uow.session).record(definition)
        selected = await self.uow.session.scalar(
            select(table.c[config.pipeline_field]).where(
                table.c.record_id == source.record_id
            )
        )
        return config.selected(selected).active

    async def impact(self, object_key: str) -> int:
        return int(
            await self.uow.session.scalar(
                select(func.count())
                .select_from(
                    crm_task_roots.join(
                        identity_table,
                        identity_table.c.id == crm_task_roots.c.record_id,
                    )
                )
                .where(
                    crm_task_roots.c.object_key == object_key,
                    identity_table.c.deleted_at.is_(None),
                )
            )
            or 0
        )

    async def source_page(
        self, object_id: UUID, after: UUID | None
    ) -> tuple[UUID, ...]:
        stmt = select(identity_table.c.id).where(
            identity_table.c.object_id == object_id,
            identity_table.c.deleted_at.is_(None),
        )
        if after is not None:
            stmt = stmt.where(identity_table.c.id > after)
        return tuple(
            await self.uow.session.scalars(
                stmt.order_by(identity_table.c.id).limit(100)
            )
        )

    async def completed_at(
        self, source: RecordReference, pipeline_id: UUID, stage: UUID
    ) -> datetime | None:
        row = (
            await self.uow.session.execute(
                select(history.c.entered_at, history.c.source)
                .where(
                    history.c.object_key == source.object_key,
                    history.c.record_id == source.record_id,
                    history.c.pipeline_id == pipeline_id,
                    history.c.to_stage_id == stage,
                )
                .order_by(history.c.entered_at.desc(), history.c.id.desc())
                .limit(1)
            )
        ).one_or_none()
        return (
            row.entered_at
            if row is not None and row.source in {"transition", "create"}
            else None
        )

    async def direct_children(
        self, source: RecordReference, root: UUID
    ) -> tuple[UUID, ...]:
        session = self.uow.session
        graph = await self.registry.catalogue(session)
        tables = self.registry.query_tables(session)
        contexts = tables.relation(graph.active_relations.get("Task", "contexts"))
        parents = tables.relation(graph.active_relations.get("Task", "parent"))
        lists = tables.relation(graph.active_relations.get("Task", "lists"))
        candidates = (
            select(contexts.c.source_id)
            .where(
                contexts.c.target_id == source.record_id,
                contexts.c.source_id != root,
                ~select(lists.c.source_id)
                .where(lists.c.source_id == contexts.c.source_id)
                .exists(),
                ~select(parents.c.source_id)
                .where(parents.c.source_id == contexts.c.source_id)
                .exists(),
                ~select(crm_task_roots.c.task_id)
                .where(crm_task_roots.c.task_id == contexts.c.source_id)
                .exists(),
                select(identity_table.c.id)
                .where(
                    identity_table.c.id == contexts.c.source_id,
                    identity_table.c.deleted_at.is_(None),
                )
                .exists(),
            )
            .order_by(contexts.c.source_id)
        )
        return tuple(await session.scalars(candidates))

    async def pending_roots(self) -> tuple[tuple[UUID, RecordReference], ...]:
        session = self.uow.session
        pending = session.info.get(_PENDING)
        if not isinstance(pending, frozenset) or not pending:
            return ()
        ids = cast("frozenset[UUID]", pending)
        set_transaction_info(session, _PENDING, frozenset[UUID]())
        rows = await session.execute(
            select(crm_task_roots)
            .where(crm_task_roots.c.task_id.in_(ids))
            .order_by(crm_task_roots.c.record_id)
        )
        return tuple(
            (row.task_id, RecordReference(row.object_key, row.record_id))
            for row in rows
        )


def remember_root_schedules(
    uow: SqlAlchemyUnitOfWork, changes: frozenset[RecordReference]
) -> None:
    if changes:
        previous = uow.session.info.get(_PENDING, frozenset())
        set_transaction_info(
            uow.session,
            _PENDING,
            previous
            | frozenset(ref.record_id for ref in changes if ref.object_key == "Task"),
        )
