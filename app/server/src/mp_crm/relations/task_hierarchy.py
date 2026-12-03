"""Task parent relationships form a forest across both mutation directions."""

from __future__ import annotations

from typing import TYPE_CHECKING

from mp_crm.records.errors import TaskHierarchyCycleError, TaskParentCompletedError
from mp_crm.relations.models import RelationEndpoint

if TYPE_CHECKING:
    from collections.abc import Mapping

    from mp_crm.orm.relations.repository import RelationRepository
    from mp_crm.records.models import RecordResult
    from mp_crm.relations.models import RecordReference
    from mp_crm.relations.writer import RelationPlan


async def validate_task_parents(
    repository: RelationRepository,
    plan: RelationPlan,
    locked: Mapping[RecordReference, RecordResult],
) -> None:
    endpoint = plan.endpoint
    relation = endpoint.relation
    if relation.source.key != "Task" or relation.spec.key != "parent":
        return
    # The relation writer already serializes all edits to this edge table.
    for reference in plan.added:
        child, parent = (
            (reference, endpoint.anchor)
            if endpoint.reverse
            else (endpoint.anchor, reference)
        )
        if (
            locked[parent].values["completed"] is True
            and locked[child].values["completed"] is not True
        ):
            raise TaskParentCompletedError
        ancestor: RecordReference | None = parent
        visited = {child}
        while ancestor is not None:
            if ancestor in visited:
                raise TaskHierarchyCycleError
            visited.add(ancestor)
            ancestor = await repository.current_to_one(
                RelationEndpoint(relation, ancestor)
            )
