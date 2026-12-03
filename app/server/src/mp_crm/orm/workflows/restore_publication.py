"""Prospective workflow state of one authorized archive publication."""

from collections.abc import Awaitable, Callable
from contextvars import ContextVar
from dataclasses import dataclass
from uuid import UUID

from mp_crm.core.workflows.actions import Action
from mp_crm.core.workflows.execution_models import PublishedWorkflow


@dataclass(frozen=True, slots=True)
class WorkflowRestorePublication:
    hook_objects: dict[UUID, str | None]
    published_versions: dict[UUID, PublishedWorkflow | None]
    actions: dict[UUID, Action]
    write_rows: Callable[[], Awaitable[None]]


workflow_restore_publication: ContextVar[WorkflowRestorePublication | None] = (
    ContextVar("workflow_restore_publication", default=None)
)
