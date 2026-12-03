"""Distribute one task from a list backlog to its board or return it to the backlog."""

from dataclasses import dataclass, field, replace
from typing import Literal
from uuid import UUID

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.model_revision import require_model_revision
from mp_crm.core.access.models import TaskWorkspaceQuery
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.record_requests import RecordPatch
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.core.access.resource_reservations import Reservations
from mp_crm.core.access.task_board_settings import TaskBoardSettings, crm_board_owner
from mp_crm.core.access.task_board_transitions import TaskBoardTransitions
from mp_crm.core.access.task_workspace import task_membership
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.contracts.value_shapes import is_object_array
from mp_crm.core.execution.i_change_recorder import IChangeRecorder
from mp_crm.orm.relations.repository import RelationRepository
from mp_crm.pipelines.errors import PipelineRequirementsError
from mp_crm.pipelines.models import Stage
from mp_crm.presentation.i_order_repository import IOrderRepository
from mp_crm.presentation.kanban_order import Placement, plan_move
from mp_crm.records.errors import fail_conflict, fail_value
from mp_crm.records.models import RecordResult
from mp_crm.records.resource_booking import ReservationChange
from mp_crm.records.selection import RecordSelection
from mp_crm.records.task_boards import BoardCatalog, TaskBoard, TaskType
from mp_crm.records.task_placement import PLACEMENT_FIELDS, TaskPlacement


@dataclass(frozen=True, slots=True)
class Distribution:
    list_id: UUID
    board_id: UUID | None
    stage_id: UUID | None
    type_id: str | None
    assignee_id: UUID | None
    expected_version: int
    model_revision: str
    time_zone: str = "UTC"
    inputs: dict[str, object] = field(default_factory=dict[str, object])
    release_future_reservations: bool = False
    reservation: ReservationChange | None = None
    placement: Placement | None = None

    def transition_values(self) -> dict[str, object]:
        if set(self.inputs) & (
            PLACEMENT_FIELDS
            | {"lists", "contexts", "assignee", "completed", "workflowStatus"}
        ):
            fail_value("Поле не может быть заполнено через диалог перехода")
        values = dict(self.inputs)
        if self.assignee_id is not None:
            values["assignee"] = str(self.assignee_id)
        return values


@dataclass(frozen=True, slots=True)
class DistributionResult:
    booking_required: bool = False
    record: RecordResult | None = None
    type_choices: tuple[str, ...] = ()
    requirements: tuple[str, ...] = ()


def _task_type(
    allowed: tuple[str, ...], selected: str | None, current: object
) -> str | None:
    if selected is not None:
        if selected not in allowed:
            fail_value("Тип задачи недоступен на этой доске")
        return selected
    if isinstance(current, str) and current in allowed:
        return current
    return allowed[0] if len(allowed) == 1 else None


class TaskDistribution:
    def __init__(  # noqa: PLR0913 - transactional policy, placement and stage dependencies
        self,
        uow: IUnitOfWork,
        authorization: RecordAuthorization,
        scope: RecordScope,
        settings: TaskBoardSettings,
        relations: RelationRepository,
        commands: AuthorizedRecordCommands,
        transitions: TaskBoardTransitions,
        reservations: Reservations,
        queries: AuthorizedRecordQueries,
        order: IOrderRepository,
        journal: IChangeRecorder,
    ) -> None:
        self.uow = uow
        self.authorization = authorization
        self.scope = scope
        self.settings = settings
        self.relations = relations
        self.commands = commands
        self.transitions = transitions
        self.reservations = reservations
        self.queries = queries
        self.order = order
        self.journal = journal

    async def distribute(
        self,
        actor: UUID,
        task_id: UUID,
        request: Distribution,
        *,
        workflow: bool = False,
        preview: bool = False,
    ) -> DistributionResult:
        async def operation() -> DistributionResult:
            catalog = await self.settings.in_transaction(
                actor, request.list_id, lock=True
            )
            decision = await self.authorization.resolve(actor, "Task")
            require_model_revision(decision, request.model_revision)
            if request.placement:
                if not decision.field_readable("stageId"):
                    raise AccessDeniedError
                await self.order.lock(decision.definition, "stageId")
            if request.reservation:
                await self.reservations.store.lock_ids({task_id})
            record = await self.settings.scoped_task(
                decision, request.list_id, task_id, lock=True
            )
            if record.version != request.expected_version:
                fail_conflict("Задача изменилась. Обновите доску")
            kind, list_id, crm_id, ambiguous = await self.relations.task_location(
                task_id
            )
            owner_id = crm_id if kind == "crm" else list_id
            if ambiguous or owner_id != request.list_id:
                fail_conflict("Задача не принадлежит выбранному списку")
            result = await self._distribute_scoped(
                actor,
                decision,
                record,
                request,
                catalog,
                workflow=workflow,
                preview=preview,
            )
            if preview or request.placement is None or result.record is None:
                return result
            return DistributionResult(
                record=await self._rank(
                    decision,
                    record,
                    result.record,
                    request,
                    request.placement,
                )
            )

        return await self.uow.execute(operation)

    async def _distribute_scoped(  # noqa: PLR0913
        self,
        actor: UUID,
        decision: RecordDecision,
        record: RecordResult,
        request: Distribution,
        catalog: BoardCatalog,
        *,
        workflow: bool,
        preview: bool,
    ) -> DistributionResult:
        # Reordering within the current column does not re-enter its stage,
        # clear an assignee in the backlog, or require its entry conditions.
        if (
            request.placement
            and (str(request.board_id) if request.board_id else None)
            == record.values.get("boardId")
            and (
                request.stage_id is None
                or str(request.stage_id) == record.values.get("stageId")
            )
            and (
                request.type_id is None
                or request.type_id == record.values.get("typeId")
            )
            and not (
                request.inputs
                or request.assignee_id
                or request.reservation
                or request.release_future_reservations
            )
        ):
            return DistributionResult(
                record=await self.queries.get(actor, "Task", record.id)
            )
        previous = next(
            (
                s
                for b in catalog.boards
                if str(b.id) == record.values.get("boardId")
                for s in b.stages
                if str(s.id) == record.values.get("stageId")
            ),
            None,
        )
        if request.board_id is None:
            if (
                request.stage_id
                or request.type_id
                or request.assignee_id
                or request.inputs
                or request.reservation
            ):
                fail_value("Возврат в бэклог не принимает параметры доски")
            current_type = record.values.get("typeId")
            placement = TaskPlacement(
                None, None, str(current_type) if current_type else None
            )
            if preview:
                return DistributionResult(record=record)
            updated = await self._save(
                actor,
                record,
                request,
                placement,
                {"assignee": None},
            )
            return DistributionResult(record=updated)
        board = next((b for b in catalog.boards if b.id == request.board_id), None)
        if board is None:
            fail_value("Доска отсутствует в этом списке")
        return await self._place(
            decision,
            record,
            request,
            board,
            previous,
            catalog,
            workflow=workflow,
            preview=preview,
        )

    async def _rank(
        self,
        decision: RecordDecision,
        original: RecordResult,
        updated: RecordResult,
        request: Distribution,
        placement: Placement,
    ) -> RecordResult:
        owner = crm_board_owner(decision, request.list_id)
        membership = task_membership(
            decision,
            TaskWorkspaceQuery(
                object_key=owner.key if owner else None,
                list_id=None if owner else request.list_id,
                board_id=request.board_id,
                backlog=request.board_id is None,
            ),
        )
        if membership is None or decision.actor_id is None:
            raise AccessDeniedError
        status = "stageId"
        option = updated.values.get(status)
        stage = str(option) if option is not None else None
        if placement.record_id is not None:
            anchor = await self.scope.require(
                decision, placement.record_id, "read", workspace=membership
            )
            if anchor.values.get(status) != option:
                fail_conflict("Карточка назначения переместилась в другую колонку")
        # Assign ranks over all records of this owner's column, including filtered
        # and unreadable neighbours. Anchor authorization above is actor-specific.
        selection = RecordSelection(
            task_workspace=replace(membership, target_visibility=None)
        )
        order = await self.order.column_order(
            decision.definition, status, stage, selection=selection
        )
        planned = plan_move(order, original.id, placement)
        if planned == order and updated.version == original.version:
            return updated
        await self.order.replace(decision.definition, status, stage, planned)
        if updated.version == original.version:
            changed = await self.order.advance_record(
                decision.definition, original.id, original.version, decision.actor_id
            )
            updated = replace(
                updated,
                version=changed.version,
                updated_at=changed.updated_at,
                updated_by=changed.updated_by,
            )
        revision = await self.order.board_revision(decision.definition, status)
        await self.order.advance_board(decision.definition, status, revision)
        self.journal.action(
            "record.order",
            "Task",
            original.id,
            {
                "view": "kanban",
                "field": status,
                "option": stage,
                "placement": placement.kind,
                "anchorId": str(placement.record_id) if placement.record_id else None,
            },
        )
        return updated

    async def _save(
        self,
        actor: UUID,
        record: RecordResult,
        request: Distribution,
        placement: TaskPlacement,
        values: dict[str, object],
    ) -> RecordResult:
        return await self.commands.update(
            actor,
            "Task",
            record.id,
            RecordPatch(
                record.version,
                request.model_revision,
                {**values, **placement.values()},
                request.time_zone,
                release_future_reservations=request.release_future_reservations,
            ),
            task_placement=placement,
        )

    async def _place(  # noqa: PLR0913 - resolved graph and workflow fallback
        self,
        decision: RecordDecision,
        record: RecordResult,
        request: Distribution,
        board: TaskBoard,
        previous: Stage | None,
        catalog: BoardCatalog,
        *,
        workflow: bool = False,
        preview: bool = False,
    ) -> DistributionResult:
        actor = decision.actor_id
        if actor is None:
            raise AccessDeniedError
        same_board = str(board.id) == record.values.get("boardId")
        stage_id = request.stage_id or (
            previous.id if same_board and previous else board.default_stage_id
        )
        target = next((s for s in board.stages if s.id == stage_id), None)
        if target is None or (
            not same_board and target.id not in board.entry_stage_ids
        ):
            fail_value("Недоступная стадия назначения")
        if workflow:
            planned_type = request.type_id or record.values.get("typeId")
            if planned_type is not None and planned_type not in board.allowed_type_ids:
                return DistributionResult(type_choices=board.allowed_type_ids)
        choice = _task_type(
            board.allowed_type_ids, request.type_id, record.values.get("typeId")
        )
        if choice is None:
            return DistributionResult(type_choices=board.allowed_type_ids)
        action = (
            "none"
            if board.auto_resource_ids and not request.reservation
            else await self._booking_action(
                record,
                next(t for t in catalog.types if t.id == choice),
                target,
                request.reservation,
            )
        )
        if action == "prompt":
            return DistributionResult(booking_required=True)
        values = request.transition_values()
        try:
            change = await self.transitions.prepare(
                decision,
                record,
                board,
                previous,
                target,
                choice,
                values,
                request.time_zone,
            )
        except PipelineRequirementsError as error:
            fields = error.details.get("fields")
            if not workflow or not is_object_array(fields) or not fields:
                raise
            return DistributionResult(requirements=tuple(str(key) for key in fields))
        if preview:
            return DistributionResult(record=record)
        updated = await self._save(
            actor, record, request, change.placement, change.values
        )
        await self.transitions.saved(change, actor, record, updated)
        return await self._finish_booking(
            actor, updated, sync=action == "sync", reservation=request.reservation
        )

    async def _finish_booking(
        self,
        actor: UUID,
        updated: RecordResult,
        *,
        sync: bool,
        reservation: ReservationChange | None,
    ) -> DistributionResult:
        if reservation:
            versions = {**reservation.expected_versions, updated.id: updated.version}
            await self.reservations.write(
                actor,
                None,
                reservation.model_copy(update={"expected_versions": versions}),
            )
        elif sync:
            await self.reservations.sync_existing_task(actor, updated.id)
        if sync or reservation:
            updated = await self.queries.get(actor, "Task", updated.id)
        return DistributionResult(record=updated)

    async def _booking_action(
        self,
        record: RecordResult,
        kind: TaskType,
        target: Stage,
        reservation: ReservationChange | None,
    ) -> Literal["none", "prompt", "create", "sync"]:
        changing = (
            kind.id != record.values.get("typeId")
            and kind.resource_modes.uses_booking
            and target.role not in {"success", "failure"}
        )
        booked = changing and bool(await self.reservations.store.slots(task=record.id))
        needs_slot = (
            changing
            and not booked
            and bool(
                record.values.get("startAt") or record.values.get("scheduledEndAt")
            )
        )
        if reservation:
            if (
                not needs_slot
                or reservation.task_id != record.id
                or reservation.expected_versions.get(record.id) != record.version
            ):
                fail_conflict("Параметры брони изменились. Откройте переход заново")
            return "create"
        if needs_slot:
            return "prompt"
        return "sync" if booked else "none"
