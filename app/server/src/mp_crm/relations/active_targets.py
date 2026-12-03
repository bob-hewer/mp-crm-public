"""Separate selectable context types from the types retained by stored links."""

from __future__ import annotations

from typing import TYPE_CHECKING

from mp_crm.presentation.entity_ui import task_context_enabled

if TYPE_CHECKING:
    from mp_crm.records.models import ObjectDefinition
    from mp_crm.relations.models import RelationDefinition


def active_targets(relation: RelationDefinition) -> tuple[ObjectDefinition, ...]:
    if relation.spec.task_contexts:
        return tuple(
            target for target in relation.targets if task_context_enabled(target)
        )
    return relation.targets
