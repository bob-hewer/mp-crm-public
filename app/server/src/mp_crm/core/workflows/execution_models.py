"""Persisted run identity is distinct from the queue's per-step delivery identity."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

from mp_crm.core.execution.models import HandlerKey

if TYPE_CHECKING:
    from datetime import datetime
    from uuid import UUID

    from pydantic import JsonValue

    from mp_crm.core.workflows.definition import Definition, Node
    from mp_crm.core.workflows.event_settings import EventSettings
    from mp_crm.core.workflows.machine import Checkpoint
    from mp_crm.core.workflows.timer_models import FieldDateSettings

WORKFLOW_HANDLER = HandlerKey("workflow.step", 1)
MAX_CHECKPOINT_BYTES = 2_000_000


@dataclass(frozen=True, slots=True)
class CompletedTransition:
    node: Node
    transition: int
    iteration: tuple[tuple[str, int], ...]
    output: JsonValue


@dataclass(frozen=True, slots=True)
class PublishedWorkflow:
    id: UUID
    workflow_id: UUID
    definition: Definition
    prepared_settings: EventSettings | FieldDateSettings | None = None
    active: bool | None = None
    activation_generation: int = 0

    @property
    def enabled(self) -> bool:
        """Live admission uses workflow state; pinned runs retain their snapshot."""
        return (
            self.active
            if self.active is not None
            else self.definition.trigger.config.get("enabled") is not False
        )


@dataclass(frozen=True, slots=True)
class WorkflowRun:
    id: UUID
    workflow_id: UUID
    version_id: UUID
    actor_id: UUID
    revision: int
    checkpoint: Checkpoint
    job_id: UUID | None
    status: str
    request_hash: str
    created_at: datetime
    finished_at: datetime | None
    trigger_kind: str = ""

    def public(self) -> dict[str, object]:
        return {
            "id": str(self.id),
            "workflowId": str(self.workflow_id),
            "versionId": str(self.version_id),
            "actorId": str(self.actor_id),
            "revision": self.revision,
            "status": self.status,
            "transitions": self.checkpoint.transitions,
            "jobId": str(self.job_id) if self.job_id else None,
            "result": self.checkpoint.result,
            "createdAt": self.created_at.isoformat(),
            "finishedAt": self.finished_at.isoformat() if self.finished_at else None,
        }


@dataclass(frozen=True, slots=True)
class InvocationReceipt:
    id: UUID
    request_hash: str
    history_expired: bool
    status: str = ""
    version_id: UUID | None = None
