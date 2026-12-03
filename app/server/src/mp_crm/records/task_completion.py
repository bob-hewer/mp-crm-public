"""Keep completion and its server timestamp together in ordinary record writes."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import TYPE_CHECKING

from mp_crm.records.errors import IncompleteSubtasksError
from mp_crm.records.filters import (
    ComparisonFilter,
    EqFilter,
    FilterGroup,
    FilterNode,
    IsNullFilter,
)
from mp_crm.records.selection import RecordSelection, RelatedTo
from mp_crm.relations.models import RecordReference

if TYPE_CHECKING:
    from mp_crm.records.models import ObjectDefinition, RecordResult, ScalarValue
    from mp_crm.records.registry import Registry
    from mp_crm.records.repository import RecordRepository


PENDING_WORKFLOW_TASK_STATES = ("form", "approval")


def task_workflow_status(record: RecordResult) -> ScalarValue:
    return record.values.get("workflowStatus") if record.object_key == "Task" else None


def task_completion_fields(object_key: str, fields: frozenset[str]) -> frozenset[str]:
    if object_key == "Task" and "completed" in fields:
        return fields | {"completedAt", "taskOutcome"}
    if object_key == "Task" and "workflowStatus" in fields:
        return fields | {"taskOutcome"}
    return fields


def apply_task_completion(
    definition: ObjectDefinition,
    current: RecordResult | None,
    values: dict[str, ScalarValue],
    *,
    outcome: str | None = None,
) -> None:
    if definition.key != "Task":
        return
    has_outcome = any(field.key == "taskOutcome" for field in definition.fields)
    if has_outcome and values.get("workflowStatus") == "cancelled":
        outcome = "failure"
        if "completed" not in values:
            values["taskOutcome"] = outcome
    if "completed" not in values:
        return
    completed = values["completed"] is True
    if has_outcome:
        if outcome:
            values["taskOutcome"] = outcome
        elif completed and current and current.values.get("taskOutcome") == "failure":
            values["taskOutcome"] = "failure"
        else:
            values["taskOutcome"] = "success" if completed else "open"
    was_completed = current is not None and current.values["completed"] is True
    if completed != was_completed and (
        not completed or values.get("completedAt") is None
    ):
        values["completedAt"] = datetime.now(UTC) if completed else None


async def require_completed_subtasks(
    repository: RecordRepository,
    registry: Registry,
    definition: ObjectDefinition,
    current: RecordResult,
    values: dict[str, ScalarValue],
) -> None:
    if definition.key != "Task" or values.get("completedAt") is None:
        return
    graph = await registry.relations(repository.session)
    relation = graph.get("Task", "parent")
    filters: tuple[FilterNode, ...] = (EqFilter("completed", "eq", value=False),)
    if any(
        field.key == "workflowStatus" and not field.archived
        for field in definition.fields
    ):
        filters += (
            FilterGroup(
                "or",
                (
                    IsNullFilter("workflowStatus", "is_null"),
                    ComparisonFilter("workflowStatus", "ne", value="cancelled"),
                ),
            ),
        )
    remaining = await repository.count(
        definition,
        filters=filters,
        selection=RecordSelection(
            related=RelatedTo(
                relation, RecordReference("Task", current.id), reverse=True
            )
        ),
    )
    if remaining:
        raise IncompleteSubtasksError
