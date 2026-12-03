"""Project human waits into ordinary Task records through the record writer."""

from dataclasses import replace

from mp_crm.core.access.record_values import RelationValueChange, split_record_values
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.access.task_board_transitions import TaskBoardTransitions
from mp_crm.core.execution.context import current_context, execution_context
from mp_crm.core.workflows.human_models import HumanTask
from mp_crm.records.errors import fail_value
from mp_crm.records.models import RecordResult
from mp_crm.records.registry import Registry
from mp_crm.records.repository import RecordRepository
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.models import RecordReference


class WorkflowTaskRecords:
    def __init__(
        self,
        registry: Registry,
        records: RecordRepository,
        writer: RecordWriter,
        relations: AuthorizedRelations,
        transitions: TaskBoardTransitions,
    ) -> None:
        self._registry = registry
        self._records = records
        self._writer = writer
        self._relations = relations
        self._transitions = transitions

    async def create(self, task: HumanTask, *, assign: bool = True) -> RecordResult:
        # Task identity is assigned by the workflow and is never an HTTP input.
        context = replace(
            current_context(), origin="workflow", suppress_automation=True
        )
        with execution_context(context):
            record = await self._writer.create(
                "Task",
                {"name": task.spec.title, "workflowStatus": task.kind},
                record_id=task.id,
            )
            if assign:
                return await self._relations.initialize_owner(task.assignee_id, record)
            return record

    async def attach_source(self, task: HumanTask, source: RecordReference) -> None:
        definition = await self._registry.get(self._records.session, source.object_key)
        if await self._records.get(definition, source.record_id) is None:
            return
        context = replace(
            current_context(), origin="workflow", suppress_automation=True
        )
        with execution_context(context):
            await self._relations.initialize_workflow_context(task.id, source)

    async def finish(self, task: HumanTask) -> None:
        if task.status == "pending":
            fail_value("A waiting action cannot be finalized")
        context = replace(
            current_context(), origin="workflow", suppress_automation=True
        )
        with execution_context(context):
            definition = await self._registry.get(self._records.session, "Task")
            record = await self._records.get(definition, task.id, include_archived=True)
            if record is None:
                # An old waiting run can resolve before the upgrade backfill.
                record = await self.create(task, assign=task.status == "completed")
            values: dict[str, object] = {"workflowStatus": task.status}
            if task.status == "completed":
                values["completed"] = True
                if task.completed_at is not None:
                    values["completedAt"] = task.completed_at.isoformat()
            if record.values.get("boardId") is None:
                await self._writer.update("Task", task.id, record.version, values)
                return
            actor = context.effective_user_id or task.assignee_id
            decision, current, transition = await self._transitions.workflow_completion(
                actor, task.id, "success" if task.status == "completed" else "failure"
            )
            if transition is None:
                await self._writer.update("Task", task.id, current.version, values)
                return
            changes = split_record_values(
                decision.definition, transition.values, creating=False
            )
            await self._relations.replace_record_values(
                RelationValueChange(
                    actor,
                    decision,
                    current,
                    changes.relations,
                    "update",
                    current.version,
                )
            )
            updated = await self._writer.update(
                "Task",
                task.id,
                current.version,
                {**changes.scalars, **values, **transition.placement.values()},
                actor_id=actor,
                task_placement=transition.placement,
            )
            await self._transitions.saved(transition, actor, current, updated)
