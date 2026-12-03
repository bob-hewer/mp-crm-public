"""Read and configure task boards within their owner's record scope."""

from collections.abc import Callable
from functools import partial
from uuid import UUID

from mp_crm.core.access.administration import AdministrativeAuthorization, permits
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.models import TaskWorkspaceQuery
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.core.access.resource_calendar import ResourceCalendar
from mp_crm.core.access.task_workspace import task_membership
from mp_crm.core.configuration.translation_parameters import ui_message
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.i_change_recorder import IChangeRecorder
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.orm.configuration.translation_text import common_translations
from mp_crm.orm.task_boards import TaskBoardRepository
from mp_crm.pipelines.access import public_graph
from mp_crm.pipelines.models import PipelineConfiguration
from mp_crm.pipelines.validation import validate_configuration
from mp_crm.presentation.entity_ui import (
    task_context_enabled,
    validate_kanban_aggregate,
)
from mp_crm.presentation.i_preference_repository import IPreferenceRepository
from mp_crm.records.errors import fail_conflict, fail_value
from mp_crm.records.models import ObjectDefinition, RecordResult
from mp_crm.records.task_boards import (
    BoardCatalog,
    BoardChange,
    CrmListOptions,
    TaskBoard,
    TaskTypeChange,
    TypeCatalog,
    initial_types,
)


def crm_board_owner(task: RecordDecision, owner_id: UUID) -> ObjectDefinition | None:
    targets = task.graph.get("Task", "contexts").targets if task.graph else ()
    return next((item for item in targets if item.id == owner_id), None)


class TaskBoardSettings:
    def __init__(  # noqa: PLR0913 - record ACL, configuration, workflow and transaction owners
        self,
        uow: IUnitOfWork,
        authorization: RecordAuthorization,
        administration: AdministrativeAuthorization,
        scope: RecordScope,
        repository: TaskBoardRepository,
        workflows: IWorkflowExecutionRepository,
        changes: IChangeRecorder,
        calendar: ResourceCalendar,
        preferences: IPreferenceRepository,
    ) -> None:
        self.calendar = calendar
        self.uow = uow
        self.authorization = authorization
        self.administration = administration
        self.scope = scope
        self.repository = repository
        self.workflows = workflows
        self.changes = changes
        self.preferences = preferences

    async def _caption(self, actor: UUID) -> Callable[[str], str]:
        locale = str((await self.preferences.get(actor)).values["language"])
        wording = await common_translations(self.repository.uow.session, locale)
        return partial(ui_message, locale, overrides=wording)

    async def in_transaction(
        self, actor: UUID, list_id: UUID, *, lock: bool = False
    ) -> BoardCatalog:
        task = await self.authorization.resolve(actor, "Task")
        task.require("read")
        target = crm_board_owner(task, list_id)
        if target is None:
            decision = await self.authorization.resolve(actor, "TaskList")
            await self.scope.require(decision, list_id, "read", lock=lock)
        else:
            if not task.field_readable("contexts") or not task_context_enabled(target):
                raise AccessDeniedError
            decision = await self.authorization.resolve(actor, target.key)
            decision.require("read")
            if lock:
                await self.repository.lock_crm_owner(list_id)
        types = await self.repository.types()
        (
            revision,
            boards,
            list_types,
            resource_ids,
            child_type,
            crm_options,
            auto_schedule_parents,
        ) = await self.repository.boards(list_id)
        return BoardCatalog(
            revision=revision,
            autoScheduleParents=auto_schedule_parents,
            crmOptions=(crm_options or CrmListOptions()) if target else None,
            listDefaultChildTypeId=child_type,
            listAllowedTypeIds=list_types,
            listResourceIds=resource_ids,
            boards=boards,
            types=types.types,
            typesRevision=types.revision,
            canConfigure=decision.administrator
            or permits(decision.policy, "settings", "update"),
        )

    async def scoped_task(
        self, task: RecordDecision, owner_id: UUID, task_id: UUID, *, lock: bool
    ) -> RecordResult:
        owner = crm_board_owner(task, owner_id)
        workspace = (
            task_membership(task, TaskWorkspaceQuery(object_key=owner.key))
            if owner
            else None
        )
        return await self.scope.require(
            task, task_id, "update", lock=lock, workspace=workspace
        )

    async def get(self, actor: UUID, list_id: UUID) -> BoardCatalog:
        async def operation() -> BoardCatalog:
            catalog = await self.in_transaction(actor, list_id)
            if catalog.types_revision == 0:
                catalog = catalog.model_copy(
                    update={"types": initial_types(await self._caption(actor))}
                )
            if catalog.can_configure:
                return catalog
            decision = await self.authorization.resolve(actor, "Task")
            boards: list[TaskBoard] = []
            for board in catalog.boards:
                graph = public_graph(board.pipeline(), decision)
                boards.append(
                    board.model_copy(
                        update={
                            "stages": graph.stages,
                            "transitions": graph.transitions,
                        }
                    )
                )
            return catalog.model_copy(update={"boards": tuple(boards)})

        return await self.uow.execute(operation, read=True)

    async def save(
        self, actor: UUID, list_id: UUID, change: BoardChange
    ) -> BoardCatalog:
        async def operation() -> BoardCatalog:
            await self.administration.require(actor, "settings", "update")
            current = await self.in_transaction(actor, list_id, lock=True)
            if current.revision != change.expected_revision:
                fail_conflict("Task board configuration changed")
            list_types = (
                change.list_allowed_type_ids
                if "list_allowed_type_ids" in change.model_fields_set
                else current.list_allowed_type_ids
            )
            resource_ids = (
                change.list_resource_ids
                if "list_resource_ids" in change.model_fields_set
                else current.list_resource_ids
            )
            allowed = set(resource_ids)
            if len(allowed) != len(resource_ids) or any(
                not set(b.auto_resource_ids) <= allowed
                or len(set(b.auto_resource_ids)) != len(b.auto_resource_ids)
                for b in change.boards
            ):
                fail_value("Выберите для доски ресурсы, доступные в настройках списка")
            added = allowed - set(current.list_resource_ids)
            if added and set(await self.calendar.targets(actor, added)) != added:
                raise AccessDeniedError
            child_type = (
                change.list_default_child_type_id
                if "list_default_child_type_id" in change.model_fields_set
                else current.list_default_child_type_id
            )
            factory_types = current.types_revision == 0
            caption = (
                await self._caption(actor)
                if factory_types or any(board.stages is None for board in change.boards)
                else None
            )
            types = initial_types(caption) if factory_types else current.types
            boards = change.model_copy(
                update={"list_default_child_type_id": child_type}
            ).configured(types, list_types, caption)
            task = await self.authorization.resolve(actor, "Task")
            for board in boards:
                if board.aggregate_field:
                    validate_kanban_aggregate(
                        task.definition.fields,
                        board.aggregate_field,
                        board.aggregate_operation,
                    )
                config = PipelineConfiguration(
                    statusField="stageId",
                    pipelineField="boardId",
                    pipelines=(board.pipeline(),),
                )
                await validate_configuration(
                    config, task.definition, self.workflows, graph=task.graph
                )
            await self.repository.require_compatible(
                task.definition, current.boards, boards
            )
            owner = crm_board_owner(task, list_id)
            crm_options = current.crm_options
            if "crm_options" in change.model_fields_set:
                if owner is None or change.crm_options is None:
                    fail_value(
                        "Параметры CRM-списка требуют действующего CRM-владельца"
                    )
                crm_options = change.crm_options
            auto_schedule_parents = (
                change.auto_schedule_parents
                if "auto_schedule_parents" in change.model_fields_set
                else current.auto_schedule_parents
            )
            await self.repository.save_boards(
                list_id,
                current.revision,
                boards,
                list_types=list_types,
                resource_ids=resource_ids,
                default_child_type_id=child_type,
                crm=owner is not None,
                crm_options=crm_options,
                auto_schedule_parents=auto_schedule_parents,
            )
            self.changes.action(
                "task.boards.configure",
                owner.key if owner else "TaskList",
                None if owner else list_id,
                {"revision": current.revision + 1},
            )
            return current.model_copy(
                update={
                    "revision": current.revision + 1,
                    "boards": boards,
                    "types": types,
                    "list_allowed_type_ids": list_types,
                    "list_resource_ids": resource_ids,
                    "list_default_child_type_id": child_type,
                    "crm_options": crm_options,
                    "auto_schedule_parents": auto_schedule_parents,
                }
            )

        return await self.uow.execute(operation)

    async def save_type(
        self, actor: UUID, key: str, change: TaskTypeChange
    ) -> TypeCatalog:
        async def operation() -> TypeCatalog:
            await self.administration.require(actor, "settings", "update")
            current = await self.repository.types()
            if current.revision != change.expected_revision:
                fail_conflict("Task type configuration changed")
            types = (
                initial_types(await self._caption(actor))
                if current.revision == 0
                else current.types
            )
            self.changes.action(
                "task.types.configure",
                "Task",
                None,
                {"typeId": key, "revision": current.revision + 1},
            )
            return await self.repository.save_types(
                current.revision, change.apply(key, types)
            )

        return await self.uow.execute(operation)
