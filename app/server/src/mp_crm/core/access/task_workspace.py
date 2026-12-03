"""Bind workspace membership to applied relations and the actor's access."""

from __future__ import annotations

from dataclasses import replace
from typing import TYPE_CHECKING

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.presentation.entity_ui import task_context_enabled
from mp_crm.records.errors import fail_value
from mp_crm.records.selection import TaskWorkspaceSelection

if TYPE_CHECKING:
    from mp_crm.core.access.decision import RecordDecision
    from mp_crm.core.access.models import RecordQuery, TaskWorkspaceQuery
    from mp_crm.relations.models import RelationDefinition


def task_membership(
    decision: RecordDecision, query: TaskWorkspaceQuery | None
) -> TaskWorkspaceSelection | None:
    if query is None:
        return None
    graph = decision.graph
    if decision.definition.key != "Task" or graph is None:
        fail_value("Task workspace membership applies only to Task")
    contexts = graph.get("Task", "contexts")
    lists = graph.get("Task", "lists")
    if (query.board_id or query.backlog) and not decision.field_readable("boardId"):
        raise AccessDeniedError
    if query.list_id is not None:
        if not decision.field_readable("lists"):
            raise AccessDeniedError
        related = replace(decision, definition=lists.target("TaskList"))
        related.require("read")
        return TaskWorkspaceSelection(
            contexts,
            lists,
            target_visibility=related.visibility("read"),
            list_id=query.list_id,
            board_id=query.board_id,
            backlog=query.backlog,
        )
    if query.object_key is None:
        return TaskWorkspaceSelection(
            contexts,
            lists,
            workflow_assignee=(
                graph.get("Task", "assignee")
                if any(
                    field.key == "workflowStatus" and not field.archived
                    for field in decision.definition.fields
                )
                else None
            ),
            actor_id=decision.actor_id,
        )
    target = contexts.target(query.object_key)
    if not decision.field_readable("contexts") or not task_context_enabled(target):
        raise AccessDeniedError
    related = replace(decision, definition=target)
    related.require("read")
    return TaskWorkspaceSelection(
        contexts,
        lists,
        crm_id=target.id,
        board_id=query.board_id,
        backlog=query.backlog,
        target_visibility=related.visibility("read"),
    )


def task_tree_parent(
    decision: RecordDecision, query: RecordQuery
) -> RelationDefinition | None:
    if not query.task_tree_roots or query.filters or (query.search or "").strip():
        return None
    if decision.definition.key != "Task":
        fail_value("Task tree selection applies only to Task")
    fields = {field.key for field in decision.definition.fields if not field.archived}
    if decision.graph and all(
        key in fields and decision.field_readable(key)
        for key in ("parent", "subtasks", "completed")
    ):
        return decision.graph.get("Task", "parent")
    return None
