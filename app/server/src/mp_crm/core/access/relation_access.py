"""One existing endpoint read prerequisite for relation pages and decorations."""

from __future__ import annotations

from dataclasses import replace
from typing import TYPE_CHECKING

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.presentation.entity_ui import task_context_enabled

if TYPE_CHECKING:
    from mp_crm.core.access.decision import RecordDecision
    from mp_crm.relations.models import RelationEndpoint


def ownership_endpoint(endpoint: RelationEndpoint) -> bool:
    return endpoint.relation.spec.source_field in {
        endpoint.relation.source.owner_field,
        endpoint.relation.source.group_field,
    }


def require_endpoint_read(decision: RecordDecision, endpoint: RelationEndpoint) -> None:
    task_context = endpoint.relation.spec.task_contexts and endpoint.reverse
    if task_context:
        task = replace(decision, definition=endpoint.relation.source)
        if not (
            task_context_enabled(decision.definition)
            and task.allows("read")
            and task.field_readable(endpoint.relation.spec.source_field)
        ):
            raise AccessDeniedError
    if endpoint.field is not None:
        if not decision.field_readable(endpoint.field):
            raise AccessDeniedError
    elif not task_context and not decision.administrator:
        # An undeclared inverse has no visible anchor field authorizing labels.
        raise AccessDeniedError
