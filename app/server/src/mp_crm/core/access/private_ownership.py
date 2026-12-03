"""Resolve enforced ownership constraints from the applied factory relationships."""

from __future__ import annotations

from typing import TYPE_CHECKING

from mp_crm.records.selection import PrivateOwnership

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.records.models import ObjectDefinition
    from mp_crm.relations.graph import RelationGraph


def private_ownership(
    definition: ObjectDefinition, graph: RelationGraph | None, actor_id: UUID | None
) -> PrivateOwnership | None:
    if graph is None:
        return None
    if definition.key in {"TaskList", "Tag"}:
        return PrivateOwnership(
            graph.get(definition.key, "owner"), actor_id, "isPrivate"
        )
    if definition.key != "Task" or not any(
        spec.key == "lists" for spec in definition.relations
    ):
        return None
    return PrivateOwnership(
        graph.get("TaskList", "owner"),
        actor_id,
        "isPrivate",
        membership=graph.get("Task", "lists"),
    )
