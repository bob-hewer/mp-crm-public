"""A stage/edge exposes requirements only when every predicate operand is readable."""

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.pipelines.models import Pipeline, Requirements, Stage
from mp_crm.records.filters import parse_filters


def readable(item: Requirements, decision: RecordDecision) -> bool:
    if any(not decision.field_readable(key) for key in item.required_fields):
        return False
    for effect in item.effects:
        if not decision.field_readable(effect.field) or not decision.field_writable(
            effect.field, "update"
        ):
            return False
        field = decision.definition.field(effect.field)
        if field.type in {"relation", "relation_many"} and not decision.allows(
            "assign"
            if field.key
            in {decision.definition.owner_field, decision.definition.group_field}
            else "relate"
        ):
            return False
    try:
        decision.validate_query(
            parse_filters(item.conditions, decision.definition), None
        )
    except AccessDeniedError:
        return False
    return True


def public_graph(pipeline: Pipeline, decision: RecordDecision) -> Pipeline:
    """Project pipeline rules without exposing hidden fields, actions or workflows."""
    stages = {stage.id: stage for stage in pipeline.stages}
    projected: list[Stage] = []
    for stage in pipeline.stages:
        show_entry = readable(stage, decision)
        projected.append(
            stage.model_copy(
                update={
                    "workflow_ids": (),
                    "exit_workflow_ids": (),
                    "effects": (),
                    "exit_required_fields": stage.exit_required_fields
                    if readable(stage.exit_requirements, decision)
                    else (),
                    "required_fields": stage.required_fields if show_entry else (),
                    "conditions": stage.conditions if show_entry else None,
                }
            )
        )
    transitions = tuple(
        item.model_copy(update={"workflow_ids": (), "effects": ()})
        for item in pipeline.transitions
        if item.active
        and readable(item, decision)
        and readable(stages[item.from_stage_id].exit_requirements, decision)
        and readable(stages[item.to_stage_id], decision)
    )
    return pipeline.model_copy(
        update={"stages": tuple(projected), "transitions": transitions}
    )
