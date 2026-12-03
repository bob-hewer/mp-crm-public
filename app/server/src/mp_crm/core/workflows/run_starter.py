"""Durable run creation inside an already authorized application transaction."""

from dataclasses import replace
from uuid import UUID

from pydantic import JsonValue

from mp_crm.core.execution.context import (
    actor_context,
    current_context,
    execution_context,
)
from mp_crm.core.execution.i_change_recorder import IChangeRecorder
from mp_crm.core.workflows.authority import require_publication_authority
from mp_crm.core.workflows.execution_models import PublishedWorkflow, WorkflowRun
from mp_crm.core.workflows.form_templates import first_inline
from mp_crm.core.workflows.human import WorkflowHumanTasks
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.core.workflows.machine import Checkpoint
from mp_crm.core.workflows.scheduler import WorkflowStepScheduler
from mp_crm.core.workflows.value_validation import WorkflowValueValidation


class WorkflowRunStarter:
    def __init__(
        self,
        repository: IWorkflowExecutionRepository,
        scheduler: WorkflowStepScheduler,
        recorder: IChangeRecorder,
        validation: WorkflowValueValidation,
        human: WorkflowHumanTasks,
    ) -> None:
        self._repository = repository
        self._scheduler = scheduler
        self._recorder = recorder
        self._validation = validation
        self._human = human

    async def start(
        self,
        actor_id: UUID,
        version: PublishedWorkflow,
        key: str,
        fingerprint: str,
        inputs: dict[str, JsonValue],
    ) -> WorkflowRun:
        await require_publication_authority(self._repository, version, actor_id)
        value_bindings: dict[str, JsonValue] = {}
        condition_types = await self._validation.validate(
            actor_id, version.definition, published=True, bindings=value_bindings
        )
        with actor_context(actor_id):
            context = replace(
                current_context(), origin="workflow", suppress_automation=True
            )
            with execution_context(context):
                run = await self._repository.create(
                    version,
                    actor_id,
                    key,
                    fingerprint,
                    Checkpoint.begin(
                        version.definition.graph,
                        inputs,
                        condition_types,
                        value_bindings,
                    ),
                )
                job_id = await self._scheduler.enqueue(run, context)
                if version.definition.trigger.kind == "action" and first_inline(
                    version.definition.graph
                ):
                    await self._human.open_first_inline(run, job_id)
                self._recorder.action(
                    "workflow.invoked",
                    "WorkflowRun",
                    run.id,
                    {"versionId": str(version.id)},
                )
                return await self._repository.get(run.id)
