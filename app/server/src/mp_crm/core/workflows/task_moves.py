"""Validate task workflow moves and run them through ordinary distribution."""

from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, JsonValue

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.task_board_settings import TaskBoardSettings
from mp_crm.core.access.task_distribution import (
    Distribution,
    DistributionResult,
    TaskDistribution,
)
from mp_crm.core.configuration.translation_parameters import ui_message
from mp_crm.core.workflows.human_models import HumanField, HumanSpec
from mp_crm.records.errors import fail_conflict, fail_value
from mp_crm.records.models import RecordResult
from mp_crm.relations.models import RecordReference


class WorkflowBoardMove(BaseModel):
    model_config = ConfigDict(extra="forbid")
    list_id: UUID = Field(alias="listId")
    source_board_id: UUID | None = Field(default=None, alias="sourceBoardId")
    board_id: UUID | None = Field(alias="boardId")
    stage_id: UUID | None = Field(default=None, alias="stageId")
    type_id: str | None = Field(default=None, alias="typeId")
    responsible_id: UUID | None = Field(default=None, alias="responsibleId")
    any_source: bool = Field(default=False, alias="anySource", strict=True)


class WorkflowTaskConflict:
    def __init__(self, spec: HumanSpec) -> None:
        self.spec = spec


class WorkflowTaskMoves:
    def __init__(
        self,
        settings: TaskBoardSettings,
        distribution: TaskDistribution,
        queries: AuthorizedRecordQueries,
        authorization: RecordAuthorization,
    ) -> None:
        self.settings = settings
        self.distribution = distribution
        self.queries = queries
        self.authorization = authorization

    async def validate(self, actor: UUID, move: WorkflowBoardMove) -> None:
        catalog = await self.settings.in_transaction(actor, move.list_id)
        boards = {b.id: b for b in catalog.boards}
        target = boards.get(move.board_id) if move.board_id is not None else None
        source = boards.get(move.source_board_id) if move.source_board_id else None
        if move.board_id is None:
            if move.stage_id or move.type_id:
                fail_value("Возврат в бэклог не принимает стадию или тип")
            return
        if target is None or (move.source_board_id and not source):
            fail_value("Выберите существующие доски списка")
        stage_id = move.stage_id or target.default_stage_id
        if stage_id not in {stage.id for stage in target.stages} or (
            not move.any_source
            and move.source_board_id != move.board_id
            and stage_id not in target.entry_stage_ids
        ):
            fail_value("Выбранная стадия недоступна для входа")
        if move.type_id is not None and move.type_id not in target.allowed_type_ids:
            fail_value("Выбранный тип недоступен на целевой доске")
        if (
            source
            and not move.type_id
            and not set(source.allowed_type_ids) <= set(target.allowed_type_ids)
        ):
            fail_value("Укажите тип задачи при переходе между этими досками")

    async def execute(  # noqa: PLR0913 - existing move inputs and explicit execution guards
        self,
        actor: UUID,
        task_id: UUID,
        move: WorkflowBoardMove,
        inputs: dict[str, JsonValue],
        reply: dict[str, JsonValue],
        *,
        time_zone: str = "UTC",
        expected_version: int | None = None,
        preview: bool = False,
    ) -> RecordResult | WorkflowTaskConflict:
        record = await self.queries.get(actor, "Task", task_id)
        if expected_version is not None and record.version != expected_version:
            fail_conflict("The task changed before the workflow transition")
        if not move.any_source and record.values.get("boardId") != (
            str(move.source_board_id) if move.source_board_id else None
        ):
            fail_conflict("Задача покинула исходную доску")
        type_id = reply.get("typeId", move.type_id)
        decision = await self.authorization.resolve(actor, "Task")
        field_keys = {field.key for field in decision.definition.fields}
        values = {
            **inputs,
            **{
                k: v
                for k, v in reply.items()
                if k in field_keys and k not in {"typeId", "confirmResourceBooking"}
            },
        }
        assignee = values.pop("assignee", None)
        try:
            assigned = UUID(str(assignee)) if assignee is not None else None
        except ValueError:
            fail_value("Choose a valid task assignee")
        result = await self.distribution.distribute(
            actor,
            task_id,
            Distribution(
                move.list_id,
                move.board_id,
                move.stage_id,
                str(type_id) if type_id is not None else None,
                assigned,
                record.version,
                record.model_revision,
                time_zone,
                inputs=dict(values),
            ),
            workflow=True,
            preview=preview,
        )
        if result.record:
            return result.record
        return await self._conflict(actor, move, record, result, decision)

    async def _conflict(
        self,
        actor: UUID,
        move: WorkflowBoardMove,
        record: RecordResult,
        result: DistributionResult,
        decision: RecordDecision,
    ) -> WorkflowTaskConflict:
        task_id = record.id
        fields: list[HumanField] = []
        if result.booking_required:
            key = "workflowMoveConfirmBooking"
            fields.append(
                HumanField(
                    key="confirmResourceBooking",
                    label=ui_message("ru", key, {}),
                    labelKey=key,
                    kind="choice",
                    options=("bookingAdded",),
                    optionLabelKeys={"bookingAdded": "workflowMoveBookingAdded"},
                )
            )
        if result.type_choices:
            catalog = await self.settings.in_transaction(actor, move.list_id)
            names = {item.id: item.name for item in catalog.types}
            fields.append(
                HumanField(
                    key="typeId",
                    label=ui_message("ru", "workflowMoveTaskType", {}),
                    labelKey="workflowMoveTaskType",
                    kind="enum",
                    config={
                        "options": [
                            {"key": key, "label": names[key]}
                            for key in result.type_choices
                        ]
                    },
                )
            )
        for key in result.requirements:
            field = decision.definition.field(key)
            desc: dict[str, object] = {
                "key": key,
                "label": key,
                "labelObject": "Task",
                "kind": field.type,
                "config": field.config,
            }
            if field.type in {"relation", "relation_many"} and decision.graph:
                relation = decision.graph.endpoint("Task", key)
                desc["allowedObjects"] = (
                    [target.key for target in relation.targets]
                    if relation.source.key == "Task"
                    and relation.spec.source_field == key
                    else [relation.source.key]
                )
            fields.append(HumanField.model_validate(desc))
        if not fields:
            fail_value("Отсутствуют данные перехода")
        assignee = move.responsible_id
        if assignee is None:
            repo = self.distribution.relations
            endpoint = await repo.endpoint(
                "Task", "assignee", RecordReference("Task", task_id), reverse=False
            )
            ref = await repo.current_to_one(endpoint)
            assignee = ref.record_id if ref else record.created_by
        if assignee is None:
            fail_value("Для конфликта не назначен ответственный")
        title_key = "workflowMoveConflictTitle"
        return WorkflowTaskConflict(
            HumanSpec(
                title=ui_message("ru", title_key, {}),
                titleKey=title_key,
                assigneeId=assignee,
                fields=tuple(fields),
            )
        )
