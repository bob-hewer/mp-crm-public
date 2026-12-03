from typing import Protocol
from uuid import UUID

from pydantic import JsonValue

from mp_crm.core.workflows.execution_models import (
    CompletedTransition,
    InvocationReceipt,
    PublishedWorkflow,
    WorkflowRun,
)
from mp_crm.core.workflows.machine import Checkpoint


class IWorkflowExecutionRepository(Protocol):
    async def accepts_pipeline_hook(
        self, workflow_id: UUID, object_key: str
    ) -> bool: ...
    async def published_actions(
        self,
        object_key: str,
        surface: str,
    ) -> tuple[dict[str, object], ...]: ...
    async def published_all(self) -> tuple[PublishedWorkflow, ...]: ...
    async def published_matching(
        self, object_key: str, kinds: tuple[str, ...]
    ) -> tuple[PublishedWorkflow, ...]: ...
    async def published(self, workflow_id: UUID) -> PublishedWorkflow: ...
    async def version(self, version_id: UUID) -> PublishedWorkflow: ...
    async def publication_actor(
        self, workflow_id: UUID, version_id: UUID
    ) -> UUID | None: ...
    async def legacy_physical_delete(
        self,
        event_id: UUID,
        object_key: str,
        record_id: UUID,
        payload: dict[str, JsonValue],
    ) -> bool: ...
    async def replay_receipt(
        self, actor_id: UUID, key: str
    ) -> InvocationReceipt | None: ...
    async def replay(
        self, actor_id: UUID, key: str, request_hash: str | None = None
    ) -> WorkflowRun | None: ...
    async def create(
        self,
        version: PublishedWorkflow,
        actor_id: UUID,
        key: str,
        request_hash: str,
        checkpoint: Checkpoint,
    ) -> WorkflowRun: ...
    async def get(self, run_id: UUID, *, lock: bool = False) -> WorkflowRun: ...
    async def for_job(
        self, job_id: UUID, *, lock: bool = False
    ) -> WorkflowRun | None: ...
    async def page(
        self, workflow_id: UUID, limit: int, offset: int
    ) -> tuple[dict[str, object], ...]: ...
    async def attach_job(self, run: WorkflowRun, job_id: UUID) -> None: ...
    async def checkpoint(
        self,
        run: WorkflowRun,
        checkpoint: Checkpoint,
        output: JsonValue = None,
        following: tuple[CompletedTransition, ...] = (),
    ) -> WorkflowRun: ...
    async def steps(
        self, run_id: UUID, limit: int, offset: int
    ) -> tuple[dict[str, object], ...]: ...
