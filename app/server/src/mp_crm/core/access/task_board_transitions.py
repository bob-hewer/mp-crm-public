"""Run checkbox and kanban changes through the same Task board transition."""

from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Literal
from uuid import UUID

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.core.access.task_board_settings import TaskBoardSettings
from mp_crm.orm.relations.repository import RelationRepository
from mp_crm.pipelines.effects import entry_effects
from mp_crm.pipelines.models import Stage, Transition
from mp_crm.pipelines.runtime import PipelineRuntime
from mp_crm.records.codec import decode, encode
from mp_crm.records.errors import fail_conflict, fail_value
from mp_crm.records.models import RecordResult
from mp_crm.records.task_boards import BoardCatalog, TaskBoard
from mp_crm.records.task_placement import TaskPlacement, check_placement_values
from mp_crm.relations.models import RecordReference


@dataclass(frozen=True, slots=True)
class BoardTransition:
    placement: TaskPlacement
    values: dict[str, object]
    previous: Stage | None
    target: Stage
    edge: Transition | None
    entered: datetime | None


class TaskBoardTransitions:
    def __init__(
        self,
        settings: TaskBoardSettings,
        authorization: RecordAuthorization,
        relations: RelationRepository,
        scope: RecordScope,
        pipelines: PipelineRuntime,
    ) -> None:
        self.settings = settings
        self.authorization = authorization
        self.relations = relations
        self.scope = scope
        self.pipelines = pipelines

    async def creation(
        self,
        decision: RecordDecision,
        record: RecordResult,
        requested: dict[str, object],
        time_zone: str,
        *,
        has_parent: bool,
    ) -> BoardTransition | TaskPlacement | None:
        actor = decision.actor_id
        if actor is None:
            raise AccessDeniedError
        kind, list_id, crm_id, ambiguous = await self.relations.task_location(record.id)
        owner = crm_id if kind == "crm" else list_id
        if ambiguous and requested:
            fail_conflict("Для назначения доски выберите один список")
        if owner is None:
            return await self.personal_placement(requested)
        catalog = await self.settings.in_transaction(actor, owner, lock=True)
        parent_board = None
        if has_parent and catalog.boards:
            endpoint = await self.relations.endpoint(
                "Task", "parent", RecordReference("Task", record.id), reverse=False
            )
            parents = await self.relations.current(endpoint)
            if parents:
                parent = await self.scope.require(
                    decision, parents[0].record_id, "read", lock=True
                )
                parent_board = next(
                    (
                        b
                        for b in catalog.boards
                        if str(b.id) == parent.values.get("boardId")
                    ),
                    None,
                )
        inherited = (parent_board.default_child_type_id if parent_board else None) or (
            catalog.list_default_child_type_id if has_parent else None
        )
        plan = self.creation_placement(catalog, requested, inherited)
        if plan is None or plan.board is None:
            return plan
        board = next(b for b in catalog.boards if b.id == plan.board)
        target = next(s for s in board.stages if s.id == plan.stage)
        if plan.task_type is None:
            fail_value("Для назначения доски выберите тип задачи")
        return await self.prepare(
            decision,
            record,
            board,
            None,
            target,
            plan.task_type,
            {},
            time_zone,
            action="create",
        )

    async def personal_placement(
        self, requested: dict[str, object]
    ) -> TaskPlacement | None:
        if requested.get("boardId") or requested.get("stageId"):
            fail_value("Для назначения доски выберите список")
        selected = requested.get("typeId")
        if selected is None:
            return None
        types = await self.settings.repository.types()
        if not isinstance(selected, str) or selected not in {t.id for t in types.types}:
            fail_value("Неизвестный тип задачи")
        return TaskPlacement(None, None, str(selected))

    @staticmethod
    def creation_placement(
        catalog: BoardCatalog, requested: dict[str, object], inherited: str | None
    ) -> TaskPlacement | None:
        by_id = {str(b.id): b for b in catalog.boards}
        selected = requested.get("typeId") or inherited
        type_id = str(selected) if selected is not None else None
        allowed = catalog.list_allowed_type_ids or tuple(t.id for t in catalog.types)
        if type_id is not None and type_id not in allowed:
            fail_value("Тип задачи недоступен в этом списке")
        board = None
        if "boardId" in requested:
            if requested["boardId"] is not None:
                board = by_id.get(str(requested["boardId"]))
                if board is None:
                    fail_value("Доска отсутствует в этом списке")
        else:
            board = next(
                (b for b in catalog.boards if (type_id or "task") in b.auto_type_ids),
                None,
            )
            if board and type_id is None:
                type_id = "task"
        if board is None:
            if requested.get("stageId") is not None:
                fail_value("Для назначения стадии выберите доску")
            return TaskPlacement(None, None, type_id) if type_id is not None else None
        return TaskBoardTransitions.entry_placement(board, type_id, requested)

    @staticmethod
    def entry_placement(
        board: TaskBoard, type_id: str | None, requested: dict[str, object]
    ) -> TaskPlacement:
        if type_id not in board.allowed_type_ids and not requested.get("typeId"):
            if len(board.allowed_type_ids) == 1:
                type_id = board.allowed_type_ids[0]
            elif "task" in board.allowed_type_ids:
                type_id = "task"
        if type_id not in board.allowed_type_ids:
            fail_value("Выберите допустимый тип задачи для доски")
        stage_id = requested.get("stageId") or str(board.default_stage_id)
        stage = next((s for s in board.entry_stage_ids if str(s) == stage_id), None)
        if stage is None:
            fail_value("Недоступная стадия назначения")
        return TaskPlacement(board.id, stage, type_id)

    async def patch_context(
        self,
        decision: RecordDecision,
        record_id: UUID,
        values: dict[str, object],
        placement: TaskPlacement | None,
    ) -> tuple[bool, TaskBoard | None]:
        if decision.definition.key != "Task":
            return False, None
        check_placement_values(values, placement)
        if placement is not None or "completed" not in values:
            return False, None
        return True, await self.completion_board(decision, record_id)

    async def completion_board(
        self, decision: RecordDecision, task_id: UUID
    ) -> TaskBoard | None:
        """Acquire the list before the task row, as the distribution command does."""
        current = await self.scope.require(decision, task_id, "update")
        if current.values.get("boardId") is None:
            return None
        if decision.actor_id is None:
            raise AccessDeniedError
        kind, record_list, crm_id, ambiguous = await self.relations.task_location(
            task_id
        )
        list_id = crm_id if kind == "crm" else record_list
        if not list_id or ambiguous:
            fail_conflict("Task board membership changed")
        if kind == "crm":
            await self.settings.scoped_task(decision, list_id, task_id, lock=False)
        catalog = await self.settings.in_transaction(
            decision.actor_id, list_id, lock=True
        )
        board = next(
            (
                item
                for item in catalog.boards
                if str(item.id) == current.values["boardId"]
            ),
            None,
        )
        if board is None:
            fail_conflict("Task board membership changed")
        return board

    async def workflow_completion(
        self, actor: UUID, task_id: UUID, final_role: Literal["success", "failure"]
    ) -> tuple[RecordDecision, RecordResult, BoardTransition | None]:
        decision = await self.authorization.resolve(actor, "Task")
        board = await self.completion_board(decision, task_id)
        current = await self.scope.require(decision, task_id, "update", lock=True)
        transition = await self.completion(
            decision, current, board, {"completed": True}, "UTC", final_role=final_role
        )
        return decision, current, transition

    async def completion(  # noqa: PLR0913 - current board, patch and final role
        self,
        decision: RecordDecision,
        current: RecordResult,
        board: TaskBoard | None,
        values: dict[str, object],
        time_zone: str,
        *,
        final_role: Literal["success", "failure"] = "success",
    ) -> BoardTransition | None:
        if current.values.get("boardId") != (str(board.id) if board else None):
            fail_conflict("Task board membership changed")
        completed = decode(decision.definition.field("completed"), values["completed"])
        if board is None or completed == current.values.get("completed"):
            return None
        previous = next(
            (s for s in board.stages if str(s.id) == current.values["stageId"]), None
        )
        if previous is None:
            fail_conflict("Task board stage changed")
        target = (
            next(s for s in board.stages if s.role == final_role)
            if completed is True
            else await self.reopen_stage(board, current, previous)
        )
        return await self.prepare(
            decision,
            current,
            board,
            previous,
            target,
            str(current.values["typeId"]),
            values,
            time_zone,
        )

    async def reopen_stage(
        self, board: TaskBoard, current: RecordResult, previous: Stage
    ) -> Stage:
        source = await self.pipelines.store.last_source(
            current.id, board.id, previous.id
        )
        return next(
            (
                s
                for s in board.stages
                if s.id == source and s.role in {"start", "normal"}
            ),
            board.start,
        )

    async def prepare(  # noqa: PLR0913 - stage event with its record candidate
        self,
        decision: RecordDecision,
        current: RecordResult,
        board: TaskBoard,
        previous: Stage | None,
        target: Stage,
        type_id: str,
        inputs: dict[str, object],
        time_zone: str,
        *,
        action: Literal["create", "update"] = "update",
    ) -> BoardTransition:
        same_board = str(board.id) == current.values.get("boardId")
        entering = not same_board or previous is None or previous.id != target.id
        edge = None
        if same_board and previous and entering:
            if previous.role in {"success", "failure"}:
                if (
                    target.id != board.start.id
                    and target.id
                    != (await self.reopen_stage(board, current, previous)).id
                ):
                    fail_value("This board stage is not a reopening target")
            else:
                edge = next(
                    (
                        item
                        for item in board.transitions
                        if item.active
                        and item.from_stage_id == previous.id
                        and item.to_stage_id == target.id
                    ),
                    None,
                )
                if edge is None:
                    fail_value("Переход между этими стадиями запрещён")
        placement = TaskPlacement(
            board.id,
            target.id,
            type_id,
            target.role in {"success", "failure"},
            target.role == "failure",
        )
        requirements = (
            target,
            *((edge,) if edge else ()),
            *((previous.exit_requirements,) if previous and entering else ()),
        )
        entered = datetime.now(UTC) if entering else None
        values = dict(inputs)
        if entered:
            values.update(
                entry_effects(
                    requirements,
                    decision.definition,
                    entered,
                    decision.actor_id,
                    time_zone,
                )
            )
            if (
                placement.completed
                or current.values.get("completed")
                or "completed" in values
            ):
                values["completed"] = placement.completed
        decision.validate_values(values, action)
        await self.pipelines.check_requirements(
            decision.definition,
            board.id,
            target,
            previous if entering else None,
            edge,
            requirements,
            {
                **{k: encode(v) for k, v in current.values.items()},
                **values,
                **placement.values(),
            },
            current,
            decision.actor_id,
        )
        return BoardTransition(placement, values, previous, target, edge, entered)

    async def saved(
        self,
        change: BoardTransition,
        actor: UUID,
        before: RecordResult,
        after: RecordResult,
    ) -> None:
        board = change.placement.board
        if change.entered is None or board is None:
            return
        last = (
            await self.pipelines.store.last_entry(
                "Task",
                before.id,
                UUID(str(before.values["boardId"])),
                change.previous.id,
            )
            if change.previous
            else None
        )
        duration = max(0, int((change.entered - last).total_seconds())) if last else 0
        await self.pipelines.record_transition(
            board,
            change.previous,
            change.target,
            change.edge,
            change.entered,
            duration,
            actor,
            before,
            after,
        )
