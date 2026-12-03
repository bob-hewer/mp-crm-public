"""Resolve relation query endpoints and related-row ACL before SQL compilation."""

from __future__ import annotations

from dataclasses import replace
from typing import TYPE_CHECKING
from uuid import UUID

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.relation_access import require_endpoint_read
from mp_crm.records.selection import RelationFilterScope, TaskResourceScope
from mp_crm.relations.active_targets import active_targets
from mp_crm.relations.models import RecordReference, RelationEndpoint

if TYPE_CHECKING:
    from mp_crm.core.access.decision import RecordDecision


def relation_filter_scope(
    decision: RecordDecision, field: str, *, effective_resource: bool = False
) -> RelationFilterScope:
    if decision.graph is None or not decision.field_readable(field):
        raise AccessDeniedError
    relation = decision.graph.endpoint(decision.definition.key, field)
    reverse = not (
        relation.source.key == decision.definition.key
        and relation.spec.source_field == field
    )
    require_endpoint_read(
        decision,
        RelationEndpoint(
            relation, RecordReference(decision.definition.key, UUID(int=0)), reverse
        ),
    )
    source = replace(decision, definition=relation.source)
    if not source.field_readable(relation.spec.source_field):
        raise AccessDeniedError
    targets = (relation.source,) if reverse else active_targets(relation)
    visible = tuple(
        (target.id, resolved.visibility("read"))
        for target in targets
        if (resolved := replace(decision, definition=target)).allows("read")
    )
    if not visible:
        raise AccessDeniedError
    extra = None
    if effective_resource:
        target_field = "resource" if field == "requestedResources" else "performer"
        allocation = replace(
            decision, definition=decision.graph.definition("Occupancy")
        )
        booking = replace(decision, definition=decision.graph.definition("Booking"))
        extra = TaskResourceScope(
            decision.field_readable("boardId"),
            decision.graph.get("Occupancy", target_field),
            decision.graph.get("Occupancy", "task"),
            decision.graph.get("Occupancy", "booking"),
            decision.graph.get("Booking", "task"),
            allocation.visibility("read")
            if allocation.allows("read")
            and all(
                allocation.field_readable(k) for k in (target_field, "task", "booking")
            )
            else None,
            booking.visibility("read")
            if booking.allows("read") and booking.field_readable("task")
            else None,
        )
    return RelationFilterScope(field, relation, reverse, visible, extra)
