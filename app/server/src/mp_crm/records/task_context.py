"""Physical CRM records can participate in the factory Task context relation."""

from __future__ import annotations

from typing import TYPE_CHECKING

from mp_crm.records.resource_booking import RESOURCE_OBJECTS

if TYPE_CHECKING:
    from mp_crm.records.models import ObjectDefinition

TASK_OBJECTS = (
    frozenset({"Task", "TaskList", "TaskListFolder", "Tag"}) | RESOURCE_OBJECTS
)


def crm_task_context_type(key: str, persistence: str) -> bool:
    return persistence == "physical" and key not in TASK_OBJECTS


def crm_task_context(definition: ObjectDefinition) -> bool:
    return crm_task_context_type(definition.key, definition.persistence)
