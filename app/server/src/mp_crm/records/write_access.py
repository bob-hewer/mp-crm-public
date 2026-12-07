"""Mutation restrictions driven by applied metadata, not entity-name branches."""

from dataclasses import dataclass

from mp_crm.records.errors import fail_rule, fail_value
from mp_crm.records.models import ObjectDefinition
from mp_crm.records.resource_booking import (
    require_reservation_command,
    validate_resource_configuration,
)
from mp_crm.records.task_placement import TaskPlacement, check_placement_values


@dataclass(frozen=True, slots=True)
class RecordWriteAccess:
    """Composition-root grant for trusted commands, never accepted from JSON/HTTP.

    This is not the future row/field ACL evaluator. Ordinary record access still
    belongs to the trusted local contour until that evaluator is implemented.
    """

    system_commands: frozenset[str] = frozenset()
    workflow_tasks: bool = False

    def check(  # noqa: C901 - ordered gates for ordinary and trusted writes
        self,
        definition: ObjectDefinition,
        action: str,
        values: dict[str, object],
        *,
        placement: TaskPlacement | None = None,
    ) -> None:
        require_reservation_command(definition.key)
        validate_resource_configuration(definition.key, values)
        privileged = definition.key in self.system_commands
        if definition.persistence == "system":
            if action in {"archive", "restore"}:
                fail_value("System lifecycle requires an implemented domain command")
            if action == "create" and not privileged:
                fail_value("System record creation requires a trusted domain command")
        if definition.key == "Task":
            check_placement_values(values, placement)
        for key in values:
            field = definition.field(key)
            if field.generated:
                fail_rule("is generated and cannot be supplied", field=key)
            if field.computed:
                fail_rule("is calculated and cannot be supplied", field=key)
            if field.archived:
                fail_rule("is archived", field=key)
            if field.editability == "read_only_after_create" and action != "create":
                fail_rule("is read-only after creation", field=key)
            workflow_projection = (
                self.workflow_tasks
                and definition.key == "Task"
                and key in {"workflowStatus", "completedAt"}
            )
            if not field.potentially_editable and not (
                privileged or workflow_projection
            ):
                fail_rule("can only be changed by a domain command", field=key)
