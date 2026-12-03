"""Resolve a checked query target for either endpoint of a relation."""

from __future__ import annotations

from typing import TYPE_CHECKING

from mp_crm.presentation.entity_ui import task_context_enabled
from mp_crm.records.errors import fail_value

if TYPE_CHECKING:
    from mp_crm.relations.models import RelationEndpoint


def relation_target_key(endpoint: RelationEndpoint, requested: str | None) -> str:
    if endpoint.reverse:
        key = endpoint.relation.source.key
    elif endpoint.relation.spec.target is not None:
        key = endpoint.relation.spec.target
    else:
        if requested is None:
            fail_value("Polymorphic query requires an explicit allowed target type")
        target = endpoint.relation.target(requested)
        if endpoint.relation.spec.task_contexts and not task_context_enabled(target):
            fail_value("Tasks are disabled on this CRM object")
        return target.key
    if requested is not None and requested != key:
        fail_value("Relation query has an incompatible target type")
    return key
