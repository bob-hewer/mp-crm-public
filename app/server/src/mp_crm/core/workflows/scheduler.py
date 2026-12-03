"""A checkpoint's next delivery is enqueued in the caller's transaction."""

from contextlib import suppress
from uuid import UUID

from mp_crm.core.execution.context import ExecutionContext
from mp_crm.core.execution.i_job_repository import IJobRepository
from mp_crm.core.execution.models import JobRequest
from mp_crm.core.execution.routing import recipient_key
from mp_crm.core.workflows.errors import WorkflowConfigurationError
from mp_crm.core.workflows.execution_models import WORKFLOW_HANDLER, WorkflowRun
from mp_crm.core.workflows.http_models import HTTP_WORKFLOW_HANDLER
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.core.workflows.machine import argument_context, current_node
from mp_crm.core.workflows.values import resolve_bound
from mp_crm.records.errors import RecordError


class WorkflowStepScheduler:
    def __init__(
        self, jobs: IJobRepository, repository: IWorkflowExecutionRepository
    ) -> None:
        self._jobs = jobs
        self._repository = repository

    async def enqueue(self, run: WorkflowRun, context: ExecutionContext) -> UUID:
        node = current_node(run.checkpoint)
        recipient = None
        if node.kind == "http":
            # The worker owns invalid-argument failure and diagnostics.
            with suppress(WorkflowConfigurationError, RecordError):
                frame = run.checkpoint.frames[-1]
                resolved = resolve_bound(
                    {"url": node.config.get("url")},
                    argument_context(run.checkpoint),
                    run.checkpoint.value_bindings.get(
                        "/".join((*frame.graph_path, node.id))
                    ),
                )
                if isinstance(resolved, dict):
                    recipient = recipient_key(resolved.get("url"))
        result = await self._jobs.enqueue(
            JobRequest(
                HTTP_WORKFLOW_HANDLER if node.kind == "http" else WORKFLOW_HANDLER,
                {"runId": str(run.id), "revision": run.revision},
                context,
                idempotency_key=f"workflow:{run.id}:{run.revision}",
                recipient_key=recipient,
            )
        )
        await self._repository.attach_job(run, result.job.id)
        return result.job.id
