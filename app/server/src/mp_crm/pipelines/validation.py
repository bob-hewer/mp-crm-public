"""One metadata validation boundary for pipeline editing and portable imports."""

from typing import Protocol
from uuid import UUID

from mp_crm.pipelines.effects import validate_effects
from mp_crm.pipelines.models import Pipeline, PipelineConfiguration
from mp_crm.records.errors import fail_value
from mp_crm.records.filters import DynamicFilter, iter_filters, parse_filters
from mp_crm.records.models import ObjectDefinition
from mp_crm.relations.graph import RelationGraph


class PipelineWorkflowLookup(Protocol):
    async def accepts_pipeline_hook(
        self, workflow_id: UUID, object_key: str
    ) -> bool: ...


async def validate_configuration(
    config: PipelineConfiguration,
    definition: ObjectDefinition,
    workflows: PipelineWorkflowLookup,
    *,
    definitions: tuple[ObjectDefinition, ...] = (),
    graph: RelationGraph | None = None,
) -> None:
    graph = graph or (RelationGraph(definitions) if definitions else None)
    for pipeline in config.pipelines:
        for item in (
            *pipeline.stages,
            *(
                stage.exit_requirements
                for stage in pipeline.stages
                if stage.exit_required_fields or stage.exit_workflow_ids
            ),
            *pipeline.transitions,
        ):
            for key in item.required_fields:
                field = definition.field(key)
                if field.archived or field.computed or not field.potentially_editable:
                    fail_value("Pipeline inputs require active editable fields")
            parsed = parse_filters(item.conditions, definition)
            if any(
                isinstance(entry, DynamicFilter)
                and entry.operand.path is not None
                and "." in entry.operand.path
                for entry in iter_filters(parsed)
            ):
                fail_value(
                    "Pipeline conditions use local fields and actor/date context"
                )
            validate_effects(item, definition, config, graph)
            for identity in item.workflow_ids:
                if not await workflows.accepts_pipeline_hook(identity, definition.key):
                    fail_value("Choose a pipeline-transition workflow for this object")


def merge_models(
    current: PipelineConfiguration,
    config: PipelineConfiguration,
    used: set[tuple[UUID, UUID]],
) -> PipelineConfiguration:
    previous = {item.id: item for item in current.pipelines}
    models: list[Pipeline] = []
    for model in config.pipelines:
        before = previous.get(model.id)
        if before is None:
            models.append(model)
            continue
        stages = {stage.id: stage for stage in model.stages}
        protected = set(before.protected_stage_ids) | {
            stage.id for stage in before.stages if stage.role != "normal"
        }
        if not protected <= stages.keys():
            fail_value("Default starting and final stages cannot be deleted")
        for stage in before.stages:
            if (model.id, stage.id) in used and stage.id not in stages:
                fail_value("Used stages cannot be deleted")
            if stage.id in stages and stages[stage.id].key != stage.key:
                fail_value("Stable stage keys cannot change")
        models.append(
            model.model_copy(update={"protected_stage_ids": tuple(sorted(protected))})
        )
    if set(previous) - {item.id for item in models}:
        fail_value("Deactivate a pipeline instead of deleting its history")
    return config.model_copy(update={"pipelines": tuple(models)})


def merge_configuration(
    current: PipelineConfiguration,
    candidate: PipelineConfiguration,
    used: set[tuple[UUID, UUID]],
) -> PipelineConfiguration:
    if current.pipelines and (
        current.status_field,
        current.pipeline_field,
        current.entered_at_field,
        current.duration_field,
    ) != (
        candidate.status_field,
        candidate.pipeline_field,
        candidate.entered_at_field,
        candidate.duration_field,
    ):
        fail_value("Pipeline managed field bindings are immutable")
    return merge_models(current, candidate, used)
