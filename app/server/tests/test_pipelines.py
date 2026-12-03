"""Pure graph, stable-identity and clock-backed stage-duration contracts."""

import hashlib
import json
from datetime import UTC, datetime, timedelta
from typing import cast
from uuid import uuid4

import pytest

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.calculations.errors import CalculationError
from mp_crm.calculations.functions import invoke
from mp_crm.pipelines.metadata import (
    default_pipeline,
    policy_revision,
    project_definition,
)
from mp_crm.pipelines.models import Pipeline, PipelineConfiguration
from mp_crm.pipelines.runtime import entry_timestamp
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import ValueValidationError
from mp_crm.records.models import RecordResult


def document() -> dict[str, object]:
    return {
        "formatVersion": 2,
        "key": "PipelineExample",
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text", "required": True},
            "amount": {"type": "integer"},
            "reason": {"type": "short_text"},
        },
    }


def test_final_stages_require_paths_and_cross_model_edges_are_rejected() -> None:
    pipeline = default_pipeline(parse_definition(document()), "status")
    data = pipeline.model_dump(mode="json", by_alias=True)
    data["transitions"] = []
    with pytest.raises(ValueValidationError, match="active path"):
        Pipeline.model_validate(data)
    broken = pipeline.transitions[0].model_copy(update={"to_stage_id": pipeline.id})
    data["transitions"] = [broken.model_dump(mode="json", by_alias=True)]
    with pytest.raises(ValueValidationError, match="unique distinct"):
        Pipeline.model_validate(data)


def test_empty_exit_settings_preserve_preexisting_published_policy_revision() -> None:
    config = PipelineConfiguration(
        pipelines=(default_pipeline(parse_definition(document()), "status"),)
    )
    legacy = config.model_dump(mode="json", by_alias=True)
    legacy["pipelines"][0].pop("wipLimit")
    legacy["pipelines"][0].pop("wipLimitPerPerformer")
    for stage in legacy["pipelines"][0]["stages"]:
        stage.pop("wipLimitPerPerformer")
        stage.pop("countsTowardBoardWip")
        stage.pop("exitRequiredFields", None)
        stage.pop("exitWorkflowIds", None)
        stage.pop("countsTowardWip", None)
        stage.pop("wipLimit", None)
    digest = hashlib.sha256(
        json.dumps(legacy, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()
    assert policy_revision(config) == digest
    legacy["pipelines"][0]["stages"][0]["countsTowardWip"] = True
    assert policy_revision(PipelineConfiguration.model_validate(legacy)) != digest


def test_stage_duration_is_current_virtual_and_cannot_be_materialized() -> None:
    definition = parse_definition(document())
    config = PipelineConfiguration(pipelines=(default_pipeline(definition, "status"),))
    projected = project_definition(definition, config)
    field = CalculationCatalogue((parse_definition(projected),)).field(
        "PipelineExample", "stageDuration"
    )
    assert field.virtual
    assert field.clock_dependent
    assert field.result_type is None
    expected_seconds = 71
    actual = invoke(
        "elapsedSeconds", (datetime.now(UTC) - timedelta(seconds=expected_seconds),)
    )
    assert isinstance(actual, int)
    assert expected_seconds <= actual <= expected_seconds + 1
    projected = project_definition(definition, config)
    fields = cast("dict[str, dict[str, object]]", projected["fields"])
    fields["stageDuration"]["storage"] = "column"
    with pytest.raises(CalculationError, match="virtual"):
        CalculationCatalogue((parse_definition(projected),))


def test_entry_timestamp_is_monotonic_even_when_wall_clock_moves_backwards() -> None:
    future = datetime.now(UTC) + timedelta(days=1)
    record = RecordResult(
        "PipelineExample", uuid4(), 1, future, future, None, {"stageEnteredAt": future}
    )
    entered = datetime.fromisoformat(entry_timestamp(record, "stageEnteredAt"))
    assert entered == future + timedelta(microseconds=1)


def test_final_option_first_keeps_unique_start_and_positions() -> None:
    source = document()
    cast("dict[str, object]", source["fields"])["status"] = {
        "type": "enum",
        "config": {"options": ["completed", "new", "cancelled"]},
    }
    pipeline = default_pipeline(parse_definition(source), "status")
    assert pipeline.start.key == "new"
    assert len({stage.key for stage in pipeline.stages}) == len(pipeline.stages)
    assert len(
        {(stage.position.x, stage.position.y) for stage in pipeline.stages}
    ) == len(pipeline.stages)
