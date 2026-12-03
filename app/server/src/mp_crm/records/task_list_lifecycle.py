"""Do not let retention silently release tasks from a private list."""

from __future__ import annotations

from typing import TYPE_CHECKING

from mp_crm.records.errors import fail_value
from mp_crm.records.selection import RecordSelection, RelatedTo
from mp_crm.relations.models import RecordReference

if TYPE_CHECKING:
    from mp_crm.records.models import RecordResult
    from mp_crm.records.registry import Registry
    from mp_crm.records.repository import RecordRepository


async def require_archivable_task_list(
    repository: RecordRepository, registry: Registry, current: RecordResult
) -> None:
    if current.object_key != "TaskList" or current.values["isPrivate"] is not True:
        return
    graph = await registry.relations(repository.session)
    relation = graph.get("Task", "lists")
    if await repository.count(
        relation.source,
        selection=RecordSelection(
            related=RelatedTo(
                relation, RecordReference("TaskList", current.id), reverse=True
            )
        ),
        include_archived=True,
    ):
        fail_value("Remove or move the tasks before deleting a private list")
