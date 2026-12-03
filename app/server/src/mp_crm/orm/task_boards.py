"""PostgreSQL catalog for list boards and versioned resource policies."""

from uuid import UUID

from sqlalchemy import delete, or_, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession

from mp_crm.orm import SqlAlchemyUnitOfWork
from mp_crm.orm.task_dependencies import require_live_rule_stages
from mp_crm.records.errors import fail_conflict, fail_value
from mp_crm.records.models import ObjectDefinition
from mp_crm.records.registry import Registry
from mp_crm.records.storage import (
    objects_table,
    record_table,
    task_board_lists,
    task_boards,
    task_type_catalog,
)
from mp_crm.records.task_boards import (
    CrmListOptions,
    TaskBoard,
    TaskType,
    TypeCatalog,
    initial_types,
)


async def read_task_types(executor: AsyncSession | AsyncConnection) -> TypeCatalog:
    row = (await executor.execute(select(task_type_catalog))).mappings().one_or_none()
    if row is None:
        return TypeCatalog(revision=0, types=initial_types())
    return TypeCatalog(
        revision=row["revision"],
        types=tuple(TaskType.model_validate(item) for item in row["types"]),
    )


class TaskBoardRepository:
    def __init__(self, uow: SqlAlchemyUnitOfWork, registry: Registry) -> None:
        self.uow, self.registry = uow, registry

    async def lock_crm_owner(self, object_id: UUID) -> None:
        await self.uow.session.execute(
            select(objects_table.c.id)
            .where(objects_table.c.id == object_id)
            .with_for_update()
        )

    async def types(self) -> TypeCatalog:
        return await read_task_types(self.uow.session)

    async def save_types(
        self, expected: int, types: tuple[TaskType, ...]
    ) -> TypeCatalog:
        table = task_type_catalog
        data = [item.model_dump(mode="json", by_alias=True) for item in types]
        if expected == 0:
            stmt = (
                pg_insert(table)
                .values(id=1, revision=1, types=data)
                .on_conflict_do_nothing()
            )
        else:
            stmt = (
                update(table)
                .where(table.c.id == 1, table.c.revision == expected)
                .values(revision=expected + 1, types=data)
            )
        if await self.uow.session.scalar(stmt.returning(table.c.revision)) is None:
            fail_conflict("Task type configuration changed")
        return TypeCatalog(revision=expected + 1, types=types)

    async def boards(
        self, list_id: UUID
    ) -> tuple[
        int,
        tuple[TaskBoard, ...],
        tuple[str, ...] | None,
        tuple[UUID, ...],
        str | None,
        CrmListOptions | None,
        bool,
    ]:
        rows = (
            await self.uow.session.execute(
                select(
                    task_board_lists.c.revision,
                    task_boards.c.definition,
                    task_board_lists.c.allowed_type_ids,
                    task_board_lists.c.resource_ids,
                    task_board_lists.c.default_child_type_id,
                    task_board_lists.c.crm_options,
                    task_board_lists.c.auto_schedule_parents,
                )
                .select_from(task_board_lists.outerjoin(task_boards))
                .where(task_board_lists.c.list_id == list_id)
                .order_by(task_boards.c.position)
            )
        ).all()
        if not rows:
            return 0, (), None, (), None, None, False
        allowed = rows[0].allowed_type_ids
        return (
            rows[0].revision,
            tuple(
                TaskBoard.model_validate(row.definition)
                for row in rows
                if row.definition is not None
            ),
            tuple(allowed) if allowed is not None else None,
            tuple(rows[0].resource_ids or ()),
            rows[0].default_child_type_id,
            CrmListOptions.model_validate(rows[0].crm_options)
            if rows[0].crm_options is not None
            else None,
            rows[0].auto_schedule_parents,
        )

    async def require_compatible(
        self,
        definition: ObjectDefinition,
        current: tuple[TaskBoard, ...],
        updated: tuple[TaskBoard, ...],
    ) -> None:
        if not current:
            return
        if any(
            r.key == "predecessors" and not r.archived for r in definition.relations
        ):
            session = self.uow.session
            graph = await self.registry.relations(session)
            edges = self.registry.query_tables(session).relation(
                graph.get("Task", "predecessors")
            )
            await require_live_rule_stages(session, edges, current, updated)
        table = record_table(definition)
        new = {item.id: item for item in updated}
        for previous in current:
            board = new.get(previous.id)
            query = (
                select(table.c.record_id)
                .where(table.c.boardId == str(previous.id))
                .limit(1)
            )
            if board:
                roles = {stage.id: stage.role for stage in board.stages}
                changed_stages = {
                    str(stage.id)
                    for stage in previous.stages
                    if roles.get(stage.id) != stage.role
                }
                removed_types = set(previous.allowed_type_ids) - set(
                    board.allowed_type_ids
                )
                if not changed_stages and not removed_types:
                    continue
                query = query.where(
                    or_(
                        table.c.stageId.in_(changed_stages),
                        table.c.typeId.in_(removed_types),
                    )
                )
            if await self.uow.session.scalar(query) is not None:
                fail_value(
                    "Move tasks before changing their board, stage role or allowed type"
                )

    async def save_boards(  # noqa: PLR0913 - versioned list settings and ownership
        self,
        list_id: UUID,
        revision: int,
        boards: tuple[TaskBoard, ...],
        *,
        list_types: tuple[str, ...] | None = None,
        resource_ids: tuple[UUID, ...] = (),
        default_child_type_id: str | None = None,
        crm: bool = False,
        crm_options: CrmListOptions | None = None,
        auto_schedule_parents: bool = False,
    ) -> None:
        session = self.uow.session
        if revision == 0:
            inserted = await session.scalar(
                pg_insert(task_board_lists)
                .values(
                    list_id=list_id,
                    revision=1,
                    allowed_type_ids=list_types,
                    resource_ids=resource_ids,
                    default_child_type_id=default_child_type_id,
                    auto_schedule_parents=auto_schedule_parents,
                    crm_options=crm_options.model_dump(by_alias=True)
                    if crm_options
                    else None,
                    **{"crm_owner" if crm else "record_owner": list_id},
                )
                .on_conflict_do_nothing()
                .returning(task_board_lists.c.list_id)
            )
            if inserted is None:
                fail_conflict("Task board configuration changed")
        else:
            updated = await session.scalar(
                update(task_board_lists)
                .where(
                    task_board_lists.c.list_id == list_id,
                    task_board_lists.c.revision == revision,
                )
                .values(
                    revision=revision + 1,
                    allowed_type_ids=list_types,
                    resource_ids=resource_ids,
                    default_child_type_id=default_child_type_id,
                    auto_schedule_parents=auto_schedule_parents,
                    crm_options=crm_options.model_dump(by_alias=True)
                    if crm_options
                    else None,
                )
                .returning(task_board_lists.c.list_id)
            )
            if updated is None:
                fail_conflict("Task board configuration changed")
        await session.execute(
            delete(task_boards).where(task_boards.c.list_id == list_id)
        )
        if boards:
            added = await session.scalars(
                pg_insert(task_boards)
                .values(
                    [
                        {
                            "id": board.id,
                            "list_id": list_id,
                            "position": index,
                            "definition": board.model_dump(mode="json", by_alias=True),
                        }
                        for index, board in enumerate(boards)
                    ]
                )
                .on_conflict_do_nothing()
                .returning(task_boards.c.id)
            )
            if len(added.all()) != len(boards):
                fail_conflict("A board identity is already in use")
