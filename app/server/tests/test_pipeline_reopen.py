"""Final edges are forbidden; only stored reads retire historical outgoing edges."""

from copy import deepcopy
from typing import cast

import pytest

from mp_crm.pipelines.metadata import default_pipeline
from mp_crm.pipelines.models import (
    Pipeline,
    PipelineConfiguration,
    Transition,
    stored_configuration,
)
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import ValueValidationError
from tests.test_pipelines import document


def legacy_document(pipeline: Pipeline) -> dict[str, object]:
    value = pipeline.model_dump(mode="json", by_alias=True)
    final = next(stage for stage in pipeline.stages if stage.role == "success")
    edge = Transition(
        name="Old return", fromStageId=final.id, toStageId=pipeline.start.id
    )
    cast("list[object]", value["transitions"]).append(
        edge.model_dump(mode="json", by_alias=True)
    )
    return value


def test_default_models_have_no_final_outgoing_edges_and_keep_reopen_label() -> None:
    model = default_pipeline(parse_definition(document()), "status")
    finals = {
        stage.id for stage in model.stages if stage.role in {"success", "failure"}
    }
    assert all(edge.from_stage_id not in finals for edge in model.transitions)
    assert model.reopen_label == "Переоткрыть"
    assert (
        Pipeline.model_validate(model.model_dump(mode="json", by_alias=True)) == model
    )


@pytest.mark.parametrize("active", [True, False])
def test_incoming_final_edges_are_rejected_even_if_inactive(*, active: bool) -> None:
    model = default_pipeline(parse_definition(document()), "status")
    raw = legacy_document(model)
    cast("list[dict[str, object]]", raw["transitions"])[-1]["active"] = active
    with pytest.raises(ValueValidationError, match="Final stages"):
        Pipeline.model_validate(raw)


def test_stored_read_normalizes_without_mutation_or_new_identities() -> None:
    model = default_pipeline(parse_definition(document()), "status")
    config = PipelineConfiguration(pipelines=(model,))
    raw = config.model_dump(mode="json", by_alias=True)
    raw["pipelines"] = [legacy_document(model)]
    original = deepcopy(raw)
    first = stored_configuration(raw)
    assert raw == original
    assert first == config
    assert stored_configuration(raw) == first
    with pytest.raises(ValueValidationError, match="Final stages"):
        PipelineConfiguration.model_validate(raw)
