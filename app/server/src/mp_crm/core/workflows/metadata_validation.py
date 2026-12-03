"""Candidate metadata checks reuse workflow rehearsal, without execution authority."""

from __future__ import annotations

from typing import TYPE_CHECKING

from pydantic import ValidationError

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.models import PolicyState
from mp_crm.core.workflows.call_contracts import input_types
from mp_crm.core.workflows.dry_run import capture, mock_arguments, rehearse_record
from mp_crm.core.workflows.human_models import HumanSpec
from mp_crm.core.workflows.publication import RECORD_KINDS, record_trigger_settings
from mp_crm.core.workflows.timer_models import FieldDateSettings
from mp_crm.core.workflows.timer_planner import validate_timer_field
from mp_crm.core.workflows.validation_errors import (
    WorkflowValidationError,
    settings_errors,
)
from mp_crm.core.workflows.value_validation import (
    object_keys,
    trigger_inputs,
    validate_graph,
)
from mp_crm.records.errors import fail_value
from mp_crm.relations.graph import RelationGraph

if TYPE_CHECKING:
    from collections.abc import Sequence

    from mp_crm.core.workflows.definition import Definition, Node
    from mp_crm.records.models import ObjectDefinition

_RECORD_NODES = frozenset(
    {"create", "read", "update", "delete", "restore", "relate", "unrelate"}
)


def _rehearse(node: Node, decisions: dict[str, RecordDecision]) -> tuple[str, ...]:
    if node.kind in _RECORD_NODES:
        key = node.config.get("objectKey")
        if not isinstance(key, str) or key not in decisions:
            return ("Referenced workflow object is absent or archived",)
        return rehearse_record(node, mock_arguments(node.config), decisions[key])
    if node.kind in {"approval", "form"}:
        try:
            specification = HumanSpec.for_step(node.kind, mock_arguments(node.config))
        except ValidationError as error:
            return settings_errors(error)
        if any(
            key not in decisions
            for field in specification.fields
            for entry in (field, *field.columns)
            for key in entry.allowed_objects
        ):
            return ("Human field references an absent or archived object",)
    return ()


def validate_workflow_metadata(
    definition: Definition, candidates: Sequence[ObjectDefinition]
) -> None:
    graph = RelationGraph(tuple(candidates))
    # These local decisions adapt existing metadata-aware validators. They are
    # never returned, persisted, or used to perform/authorize an operation.
    decisions = {
        item.key: RecordDecision(
            item, PolicyState(0, ()), administrator=True, graph=graph
        )
        for item in candidates
        if not item.archived
    }
    trigger = definition.trigger
    inputs = input_types(trigger)
    errors: list[str] = []
    if trigger.object_key:
        current = decisions.get(trigger.object_key)
        if current is None:
            fail_value("Workflow trigger references an absent or archived object")
        if trigger.kind in RECORD_KINDS:
            capture(errors, lambda: record_trigger_settings(trigger, current))
        elif trigger.kind == "field_date":
            capture(
                errors,
                lambda: validate_timer_field(
                    current,
                    FieldDateSettings.model_validate(trigger.config.get("timer")),
                ),
            )
        inputs = trigger_inputs(definition, current)
    unavailable = {
        key: "Referenced workflow object is absent or archived"
        for key in object_keys(definition.graph)
        if key not in decisions
    }
    validate_graph(definition.graph, decisions, inputs, errors, unavailable, _rehearse)
    if errors:
        raise WorkflowValidationError(tuple(dict.fromkeys(errors)))
