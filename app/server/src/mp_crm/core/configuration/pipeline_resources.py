"""Portable pipeline owner documents, without revisions, history or persistence."""

from __future__ import annotations

from typing import TYPE_CHECKING

from pydantic import Field, TypeAdapter, ValidationError

from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.pipelines.models import PipelineConfiguration, PipelineModel
from mp_crm.records.errors import fail_definition

if TYPE_CHECKING:
    from collections.abc import Sequence
    from uuid import UUID

MAX_PIPELINE_OWNERS = 100


class PipelineResource(PipelineModel):
    object_key: str = Field(alias="objectKey", pattern=r"^[A-Z][A-Za-z0-9]{0,62}$")
    configuration: PipelineConfiguration


def _explicit_identities(raw: object) -> None:
    if not is_object_array(raw):
        fail_definition("Pipeline resources must be an array")
    for resource in raw:
        if not is_string_object(resource):
            fail_definition("Invalid pipeline resource")
        config = resource.get("configuration")
        if not is_string_object(config):
            fail_definition("Pipeline resource requires its owner configuration")
        models = config.get("pipelines")
        if not is_object_array(models):
            fail_definition("Pipeline resource requires its owner configuration")
        for model in models:
            if not is_string_object(model) or "id" not in model:
                fail_definition("Portable pipeline identities must be explicit")
            for name in ("stages", "transitions"):
                entries = model.get(name)
                if not is_object_array(entries) or any(
                    not is_string_object(entry) or "id" not in entry
                    for entry in entries
                ):
                    fail_definition("Portable graph identities must be explicit")


def parse_pipeline_resources(raw: object) -> tuple[PipelineResource, ...]:
    _explicit_identities(raw)
    try:
        resources = TypeAdapter(tuple[PipelineResource, ...]).validate_python(raw)
    except ValidationError as error:
        fail_definition(f"Invalid pipeline resources: {error}")
    if len(resources) > MAX_PIPELINE_OWNERS or len(
        {item.object_key for item in resources}
    ) != len(resources):
        fail_definition("Pipeline owner resources require bounded unique object keys")
    identities: set[UUID] = set()
    for resource in resources:
        if not resource.configuration.pipelines:
            fail_definition("A portable pipeline owner cannot be empty")
        for model in resource.configuration.pipelines:
            nodes = [
                model.id,
                *(stage.id for stage in model.stages),
                *(edge.id for edge in model.transitions),
            ]
            if len(set(nodes)) != len(nodes) or identities.intersection(nodes):
                fail_definition("Pipeline graph UUIDs must be globally unique")
            identities.update(nodes)
            if not set(model.protected_stage_ids) <= {
                stage.id for stage in model.stages
            }:
                fail_definition("Protected stages must exist in their pipeline")
    return tuple(sorted(resources, key=lambda item: item.object_key))


def pipeline_payload(resources: Sequence[PipelineResource]) -> list[dict[str, object]]:
    return [
        item.model_dump(mode="json", by_alias=True)
        for item in sorted(resources, key=lambda item: item.object_key)
    ]
