"""Execution authority comes from authenticated immutable publication evidence."""

from __future__ import annotations

from typing import TYPE_CHECKING
from uuid import UUID

from mp_crm.core.execution.context import current_context
from mp_crm.core.identity.virtual_identity_models import SYSTEM_USER_ID
from mp_crm.core.workflows.errors import WorkflowConfigurationError

if TYPE_CHECKING:
    from mp_crm.core.workflows.definition import Trigger
    from mp_crm.core.workflows.execution_models import PublishedWorkflow, WorkflowRun
    from mp_crm.core.workflows.i_execution_repository import (
        IWorkflowExecutionRepository,
    )

AUTHORITY_TRIGGERS = frozenset({"schedule", "field_date", "webhook", "purge"})
AUTHORITY_ERROR = (
    "Workflow execution principal has no matching authenticated publication; "
    "republish the workflow with your current account"
)


def publisher_pin(trigger: Trigger) -> UUID | None:
    raw = trigger.config.get("publisherId")
    if not isinstance(raw, str):
        return None
    try:
        return UUID(raw)
    except ValueError:
        return None


async def require_publication_authority(
    repository: IWorkflowExecutionRepository,
    version: PublishedWorkflow,
    actor_id: UUID | None,
) -> None:
    if actor_id == SYSTEM_USER_ID:
        raise WorkflowConfigurationError(AUTHORITY_ERROR)
    if (
        version.definition.trigger.kind not in AUTHORITY_TRIGGERS
        and current_context().actor_user_id != SYSTEM_USER_ID
    ):
        return
    publisher = await repository.publication_actor(version.workflow_id, version.id)
    pin = publisher_pin(version.definition.trigger)
    if (
        publisher is None
        or publisher != actor_id
        or ("publisherId" in version.definition.trigger.config and pin != publisher)
        or (version.definition.trigger.kind == "purge" and pin != publisher)
    ):
        raise WorkflowConfigurationError(AUTHORITY_ERROR)


def bind_publication_actor(trigger: Trigger, actor_id: UUID) -> Trigger:
    return trigger.model_copy(
        update={"config": {**trigger.config, "publisherId": str(actor_id)}}
    )


async def require_run_authority(
    repository: IWorkflowExecutionRepository, run: WorkflowRun
) -> None:
    if (
        run.trigger_kind in AUTHORITY_TRIGGERS
        or run.actor_id == SYSTEM_USER_ID
        or current_context().actor_user_id == SYSTEM_USER_ID
    ):
        await require_publication_authority(
            repository, await repository.version(run.version_id), run.actor_id
        )
