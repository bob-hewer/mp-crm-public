"""Undated assignments and visible candidates for the resource calendar."""

from uuid import UUID

from pydantic import Field
from sqlalchemy import ColumnElement, or_, select

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordPatch
from mp_crm.core.access.resource_calendar import ResourceCalendar
from mp_crm.core.access.task_board_settings import TaskBoardSettings
from mp_crm.orm.relations.repository import RelationRepository
from mp_crm.orm.task_boards import read_task_types
from mp_crm.orm.task_wip import check_task_board_limits, wip_allowed
from mp_crm.records.errors import BoardAdmissionError, fail_value
from mp_crm.records.resource_booking import ResourceModel
from mp_crm.records.storage import identity_table, task_boards
from mp_crm.records.task_boards import TaskBoard


class Assignment(ResourceModel):
    target_ids: list[UUID] = Field(alias="targetIds", max_length=100)
    expected_version: int = Field(alias="expectedVersion", gt=0)
    model_revision: str = Field(alias="modelRevision")


class ResourceBacklog(ResourceModel):
    target_ids: list[UUID] = Field(alias="targetIds", min_length=1, max_length=100)
    limit: int = Field(default=50, ge=1, le=100)
    offset: int = Field(default=0, ge=0)


class WipPreview(ResourceModel):
    board_id: UUID = Field(alias="boardId")
    stage_id: UUID = Field(alias="stageId")
    type_id: str = Field(alias="typeId")
    assignee_id: UUID | None = Field(default=None, alias="assigneeId")


class TaskResources:
    def __init__(
        self,
        calendar: ResourceCalendar,
        commands: AuthorizedRecordCommands,
        boards: TaskBoardSettings,
        relations: RelationRepository,
    ) -> None:
        self.relations = relations
        self.calendar, self.store, self.commands, self.boards = (
            calendar,
            calendar.store,
            commands,
            boards,
        )

    async def assigned(
        self, actor: UUID, task: UUID, change: Assignment | None = None
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            decision = await self.calendar.auth.resolve(actor, "Task")
            row = await self.calendar.scope.require(
                decision, task, "update" if change else "read", lock=change is not None
            )
            fields = ("requestedResources", "requestedPerformers")
            if not all(decision.field_readable(k) for k in fields):
                raise AccessDeniedError
            targets = await self.calendar.targets(actor)
            selected = await self.store.assignments({task})
            previous = selected.get(task, set())
            editable = (
                previous <= targets.keys()
                and all(decision.field_writable(k, "update") for k in fields)
                and decision.allows("update")
                and bool(
                    await self.calendar.scope.visible_ids(decision, (task,), "update")
                )
            )
            if change:
                if not editable or not set(change.target_ids) <= targets.keys():
                    raise AccessDeniedError
                previous = set(change.target_ids)
                values: dict[str, object] = {
                    field: [str(i) for i in sorted(previous) if targets[i].key == key]
                    for key, field in zip(
                        ("PlanningResource", "Performer"), fields, strict=True
                    )
                }
                row = await self.commands.update(
                    actor,
                    "Task",
                    task,
                    RecordPatch(change.expected_version, change.model_revision, values),
                )
            return {
                "targetIds": [str(i) for i in sorted(previous & targets.keys())],
                "expectedVersion": row.version,
                "modelRevision": decision.model_revision,
                "canEdit": editable,
            }

        return await self.calendar.uow.execute(operation, read=change is None)

    async def preview(
        self, actor: UUID, task: UUID, request: WipPreview
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            decision = await self.calendar.auth.resolve(actor, "Task")
            await self.calendar.scope.require(decision, task, "update")
            kind, list_id, crm_id, ambiguous = await self.relations.task_location(task)
            owner = crm_id if kind == "crm" else list_id
            if owner is None or ambiguous:
                fail_value("Choose a board on the task workspace")
            row = await self.boards.scoped_task(decision, owner, task, lock=False)
            catalog = await self.boards.in_transaction(actor, owner)
            board = next((b for b in catalog.boards if b.id == request.board_id), None)
            if (
                not board
                or request.type_id not in board.allowed_type_ids
                or not any(s.id == request.stage_id for s in board.stages)
            ):
                fail_value("Choose a stage and type on this task list")
            values: dict[str, object] = {
                "boardId": str(board.id),
                "stageId": str(request.stage_id),
                "typeId": request.type_id,
                "completed": False,
            }
            if request.assignee_id:
                if request.assignee_id != actor:
                    user = await self.calendar.auth.resolve(
                        actor, "User", reference=True
                    )
                    await self.calendar.scope.require(user, request.assignee_id, "read")
                values["assignee"] = str(request.assignee_id)
            try:
                await check_task_board_limits(self.store, row, values, lock=False)
            except BoardAdmissionError as error:
                return {"allowed": False, "reason": str(error)}
            allowed = await wip_allowed(self.store, row, values, lock=False)
            return {
                "allowed": allowed,
                **({} if allowed else {"reason": "Достигнут лимит задач исполнителя"}),
            }

        return await self.calendar.uow.execute(operation, read=True)

    async def backlog(self, actor: UUID, request: ResourceBacklog) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            targets = await self.calendar.targets(actor, set(request.target_ids))
            all_targets = await self.calendar.targets(actor)
            decision = await self.calendar.auth.resolve(actor, "Task")
            if not all(
                decision.field_readable(k)
                for k in ("name", "typeId", "requestedResources", "requestedPerformers")
            ):
                raise AccessDeniedError
            allowed_lists, allowed_objects = await self.calendar.allowed_sources(actor)
            types = await read_task_types(self.store.records.session)
            kinds = {
                t.id: {
                    k
                    for k in ("place", "person", "equipment")
                    if getattr(t.resource_modes, k) == "booking"
                }
                for t in types.types
            }
            boards = {
                str(board.id): board
                for board in (
                    TaskBoard.model_validate(raw)
                    for raw in await self.store.records.session.scalars(
                        select(task_boards.c.definition)
                    )
                )
            }
            configured = {
                key: set(board.auto_resource_ids)
                for key, board in boards.items()
                if board.auto_resource_ids
            }
            matching = [i for i, refs in configured.items() if refs & targets.keys()]
            graph = await self.store.graph()
            tables = self.store.tables()
            tasks = tables.record(graph.definition("Task"))
            active = identity_table.alias()
            has_booking: list[ColumnElement[bool]] = []
            for key in ("Booking", "Occupancy"):
                edge = tables.relation(graph.get(key, "task"))
                has_booking.append(
                    select(1)
                    .select_from(edge.join(active, active.c.id == edge.c.source_id))
                    .where(
                        edge.c.target_id == tasks.c.record_id,
                        active.c.deleted_at.is_(None),
                    )
                    .correlate(tasks)
                    .exists()
                )
            booked = or_(*has_booking)
            query = (
                select(
                    tasks.c.record_id,
                    tasks.c.name,
                    tasks.c.typeId,
                    tasks.c.boardId,
                    identity_table.c.version,
                    booked,
                )
                .join(identity_table, identity_table.c.id == tasks.c.record_id)
                .where(
                    identity_table.c.deleted_at.is_(None),
                    tasks.c.completed.is_not(True),
                    tasks.c.startAt.is_(None),
                    tasks.c.scheduledEndAt.is_(None),
                    or_(
                        tasks.c.boardId.in_(matching),
                        tasks.c.typeId.in_(
                            [
                                k
                                for k, v in kinds.items()
                                if v & {t.kind for t in targets.values()}
                            ]
                        ),
                    ),
                    or_(tasks.c.boardId.in_(matching), ~booked),
                )
                .order_by(tasks.c.record_id)
            )
            results: list[dict[str, object]] = []
            last: UUID | None = None
            while len(results) <= request.limit + request.offset:
                page = (
                    await self.store.records.session.execute(
                        (
                            query.where(tasks.c.record_id > last) if last else query
                        ).limit(100)
                    )
                ).all()
                if not page:
                    break
                ids = {row[0] for row in page}
                visible = await self.calendar.visible(actor, "Task", ids)
                visible = await self.store.eligible_sources(
                    visible, set(allowed_lists), allowed_objects
                )
                assigned = await self.store.assignments(visible)
                booked_tasks = {row[0] for row in page if row[5] and row[0] in visible}
                occupied: set[tuple[UUID | None, UUID]] = (
                    {
                        (s.task, s.target)
                        for s in await self.store.slots(tasks=booked_tasks)
                    }
                    if booked_tasks
                    else set()
                )
                for i, name, kind, board_id, version, _ in page:
                    board_targets = configured.get(str(board_id), set())
                    if any((i, target) in occupied for target in board_targets):
                        continue
                    refs = assigned.get(i, set()) | board_targets
                    if i not in visible or not refs <= all_targets.keys():
                        continue
                    if board_targets & targets.keys() or (
                        not board_targets
                        and any(
                            t.kind in kinds.get(kind, set())
                            and (
                                t.id in refs
                                or not any(all_targets[r].kind == t.kind for r in refs)
                            )
                            for t in targets.values()
                        )
                    ):
                        results.append(
                            {
                                "id": str(i),
                                "name": name,
                                "version": version,
                                "typeId": kind,
                                "minutes": boards[board_id].calendar_duration_minutes
                                if board_id in boards
                                and decision.field_readable("boardId")
                                else 30,
                                "targetIds": [str(r) for r in sorted(refs)],
                            }
                        )
                last = page[-1][0]
            result_page = results[request.offset : request.offset + request.limit]
            await self._backlog_presentation(
                actor, decision, result_page, allowed_lists, allowed_objects
            )
            return {
                "tasks": result_page,
                "hasMore": len(results) > request.offset + request.limit,
            }

        return await self.calendar.uow.execute(operation, read=True)

    async def _backlog_presentation(
        self,
        actor: UUID,
        decision: RecordDecision,
        result_page: list[dict[str, object]],
        allowed_lists: dict[UUID, str],
        allowed_objects: set[str],
    ) -> None:
        ids = tuple(UUID(str(item["id"])) for item in result_page)
        if not ids:
            return
        graph = await self.store.graph()
        tables = self.store.tables()
        locations = await self.relations.task_locations(ids)
        crm_keys = {d.id: d.key for d in graph.get("Task", "contexts").targets}
        list_decision = await self.calendar.decision(actor, "TaskList")
        list_ids = {loc[1] for loc in locations.values() if loc[1] in allowed_lists}
        colors = {}
        if list_ids and list_decision and list_decision.field_readable("color"):
            lists = tables.record(graph.definition("TaskList"))
            if "color" in lists.c:
                colors = dict(
                    (
                        await self.store.records.session.execute(
                            select(lists.c.record_id, lists.c.color).where(
                                lists.c.record_id.in_(list_ids)
                            )
                        )
                    )
                    .tuples()
                    .all()
                )
        parents = {}
        if decision.field_readable("parent"):
            edges = tables.relation(graph.get("Task", "parent"))
            candidates = dict(
                (
                    await self.store.records.session.execute(
                        select(edges.c.source_id, edges.c.target_id).where(
                            edges.c.source_id.in_(ids)
                        )
                    )
                )
                .tuples()
                .all()
            )
            readable = await self.calendar.visible(
                actor, "Task", set(candidates.values())
            )
            parents = {
                child: parent
                for child, parent in candidates.items()
                if parent in readable
            }
        for item, task_id in zip(result_page, ids, strict=True):
            _, list_id, crm_id, _ = locations[task_id]
            if (
                list_id is not None
                and list_id in allowed_lists
                and decision.field_readable("lists")
            ):
                item.update(
                    listId=str(list_id),
                    listName=allowed_lists[list_id],
                    color=colors.get(list_id),
                )
            elif (
                crm_id is not None
                and crm_id in crm_keys
                and crm_keys[crm_id] in allowed_objects
                and decision.field_readable("contexts")
            ):
                item["crmObject"] = crm_keys[crm_id]
            if task_id in parents:
                item["parentId"] = str(parents[task_id])
