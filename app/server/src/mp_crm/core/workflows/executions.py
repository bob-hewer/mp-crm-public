"""Manual execution and recovery; current administrator rights are checked each time."""

import hashlib
from dataclasses import dataclass
from uuid import UUID

from pydantic import JsonValue

from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.access.models import PermissionAction
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.context import (
    actor_context,
)
from mp_crm.core.execution.i_change_recorder import IChangeRecorder
from mp_crm.core.execution.i_job_repository import IJobRepository
from mp_crm.core.execution.json_codec import canonical_json
from mp_crm.core.execution.models import JobRecord
from mp_crm.core.workflows.definition import Graph
from mp_crm.core.workflows.execution_models import WorkflowRun
from mp_crm.core.workflows.human import WorkflowHumanTasks
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.core.workflows.run_starter import WorkflowRunStarter
from mp_crm.core.workflows.scheduler import WorkflowStepScheduler
from mp_crm.core.workflows.values import resolve_input_bindings
from mp_crm.records.errors import fail_conflict, fail_value

MAX_KEY = 128
MAX_PAGE = 100


def validate_executable(graph: Graph) -> None:
    for node in graph.nodes:
        if node.kind not in {
            "trigger",
            "create",
            "read",
            "update",
            "delete",
            "restore",
            "relate",
            "unrelate",
            "condition",
            "call",
            "foreach",
            "approval",
            "form",
            "http",
            "end",
        }:
            fail_value("Workflow contains a node without an installed executor")
        if node.body is not None:
            validate_executable(node.body)


@dataclass(frozen=True)
class WorkflowExecutionPorts:
    uow: IUnitOfWork
    authorization: AdministrativeAuthorization
    repository: IWorkflowExecutionRepository
    scheduler: WorkflowStepScheduler
    jobs: IJobRepository
    recorder: IChangeRecorder
    human_tasks: WorkflowHumanTasks
    starter: WorkflowRunStarter


class WorkflowExecutions:
    def __init__(self, ports: WorkflowExecutionPorts) -> None:
        self._starter = ports.starter
        self._uow = ports.uow
        self._authorization = ports.authorization
        self._repository = ports.repository
        self._scheduler = ports.scheduler
        self._jobs = ports.jobs
        self._recorder = ports.recorder
        self._human_tasks = ports.human_tasks

    async def _authorize(
        self, actor_id: UUID, action: PermissionAction = "update"
    ) -> None:
        await self._authorization.require(actor_id, "automations", action)

    async def invoke(
        self,
        actor_id: UUID,
        workflow_id: UUID,
        key: str,
        inputs: dict[str, JsonValue],
        *,
        input_bindings: dict[str, JsonValue] | None = None,
    ) -> WorkflowRun:
        if not 1 <= len(key) <= MAX_KEY or not key.isascii() or not key.isprintable():
            fail_value("Invalid workflow idempotency key")
        request: dict[str, JsonValue] = {
            "workflowId": str(workflow_id),
            "inputs": inputs,
        }
        if input_bindings:
            request["inputBindings"] = input_bindings
        fingerprint = hashlib.sha256(canonical_json(request).encode()).hexdigest()

        async def operation() -> WorkflowRun:
            await self._authorize(actor_id)
            replay = await self._repository.replay(actor_id, key, fingerprint)
            if replay is not None:
                if replay.request_hash != fingerprint:
                    fail_conflict(
                        "Idempotency key was already used with different input"
                    )
                return replay
            version = await self._repository.published(workflow_id)
            if not version.enabled:
                fail_value("Workflow is inactive")
            if version.definition.trigger.kind != "action":
                fail_value("Manual invocation requires an Action trigger")
            validate_executable(version.definition.graph)
            if input_bindings and inputs.keys() & input_bindings.keys():
                fail_value("Manual input names must be unique")
            values = (
                {**inputs, **resolve_input_bindings(input_bindings)}
                if input_bindings
                else inputs
            )
            return await self._starter.start(
                actor_id, version, key, fingerprint, values
            )

        return await self._uow.execute(operation)

    async def get(
        self, actor_id: UUID, run_id: UUID, limit: int = 100, offset: int = 0
    ) -> dict[str, object]:
        if not 1 <= limit <= MAX_PAGE or offset < 0:
            fail_value("Invalid workflow step history page")

        async def operation() -> dict[str, object]:
            await self._authorize(actor_id, "read")
            run = await self._repository.get(run_id)
            history = await self._repository.steps(run_id, limit + 1, offset)
            return {
                **run.public(),
                "steps": list(history[:limit]),
                "hasMoreSteps": len(history) > limit,
                "stepOffset": offset,
            }

        return await self._uow.execute(operation, read=True)

    async def page(
        self, actor_id: UUID, workflow_id: UUID, limit: int = 50, offset: int = 0
    ) -> tuple[dict[str, object], ...]:
        if not 1 <= limit <= MAX_PAGE or offset < 0:
            fail_value("Invalid workflow history page")

        async def operation() -> tuple[dict[str, object], ...]:
            await self._authorize(actor_id, "read")
            return await self._repository.page(workflow_id, limit, offset)

        return await self._uow.execute(operation, read=True)

    async def control(
        self, actor_id: UUID, run_id: UUID, revision: int, *, retry: bool
    ) -> WorkflowRun:
        async def operation() -> WorkflowRun:
            await self._authorize(actor_id)
            run = await self._repository.get(run_id, lock=True)
            if run.revision != revision:
                fail_conflict("Workflow run changed")
            if retry and run.status != "failed":
                fail_conflict("Only a failed step can be retried")
            if not retry and not (
                run.status in {"queued", "running", "failed", "waiting"}
                # Reconcile a queue cancellation written before lifecycle hooks.
                or (run.status == "cancelled" and run.checkpoint.status == "running")
            ):
                fail_conflict("Workflow run is not cancellable")
            with actor_context(actor_id):
                if (
                    not retry
                    and run.job_id is not None
                    and run.status not in {"failed", "waiting"}
                ):
                    job = await self._jobs.get(run.job_id)
                    await self._jobs.cancel(job.id, job.version)
                if not retry:
                    return await self._cancel(run)
                updated = await self._repository.checkpoint(
                    run, run.checkpoint.model_copy(update={"status": "running"})
                )
                if run.job_id is None:
                    fail_conflict("Failed workflow has no delivery")
                original = await self._jobs.get(run.job_id)
                await self._scheduler.enqueue(updated, original.context)
                self._recorder.action(
                    "workflow.retry",
                    "WorkflowRun",
                    run_id,
                    {"revision": updated.revision},
                )
                return await self._repository.get(run_id)

        return await self._uow.execute(operation)

    async def cancel_delivery(self, job: JobRecord, expected_version: int) -> JobRecord:
        """Called inside Jobs authorization/UoW, before the queue row is locked."""
        run = await self._repository.for_job(job.id, lock=True)
        result = await self._jobs.cancel(job.id, expected_version)
        if run is not None:
            await self._cancel(run)
        return result

    async def _cancel(self, run: WorkflowRun) -> WorkflowRun:
        await self._human_tasks.cancel(run.id)
        updated = await self._repository.checkpoint(
            run, run.checkpoint.model_copy(update={"status": "cancelled"})
        )
        self._recorder.action(
            "workflow.cancelled", "WorkflowRun", run.id, {"revision": updated.revision}
        )
        return updated
