"""Portable pipeline identities are explicit and use the normal graph validator."""

from copy import deepcopy
from typing import cast

import pytest

from mp_crm.core.configuration.bundle import ConfigurationBundle, upgrade_bundle
from mp_crm.fields.configuration import normalize_config
from mp_crm.pipelines.metadata import default_pipeline, project_definition
from mp_crm.pipelines.models import PipelineConfiguration
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError, ValueValidationError
from tests.test_pipelines import document


def portable_bundle() -> dict[str, object]:
    definition = parse_definition(document())
    config = PipelineConfiguration(pipelines=(default_pipeline(definition, "status"),))
    return {
        "formatVersion": 3,
        "entities": [project_definition(definition, config)],
        "catalogs": [],
        "layouts": [],
        "navigation": None,
        "translations": {},
        "pipelines": [
            {
                "objectKey": definition.key,
                "configuration": config.model_dump(mode="json", by_alias=True),
            }
        ],
    }


def owner_model(bundle: dict[str, object]) -> dict[str, object]:
    owner = cast("list[dict[str, object]]", bundle["pipelines"])[0]
    config = cast("dict[str, object]", owner["configuration"])
    return cast("list[dict[str, object]]", config["pipelines"])[0]


@pytest.mark.parametrize("version", [1, 2])
def test_upgrade_adds_no_invented_owner_and_preserves_input(version: int) -> None:
    source = portable_bundle()
    source.pop("pipelines")
    source["formatVersion"] = version
    if version == 1:
        source.pop("catalogs")
    original = deepcopy(source)
    upgraded = upgrade_bundle(source)
    assert source == original
    assert upgraded["pipelines"] == []
    assert upgraded["formatVersion"] == 4  # noqa: PLR2004 - portable format.


@pytest.mark.parametrize("kind", ["model", "stage", "transition"])
def test_bundle_rejects_implicit_random_graph_identities(kind: str) -> None:
    source = portable_bundle()
    model = owner_model(source)
    target = (
        model
        if kind == "model"
        else cast(
            "list[dict[str, object]]",
            model["stages" if kind == "stage" else "transitions"],
        )[0]
    )
    target.pop("id")
    with pytest.raises(DefinitionError, match="identities must be explicit"):
        ConfigurationBundle.parse(source)


def test_bundle_rejects_graph_uuid_reused_across_owner_objects() -> None:
    source = portable_bundle()
    definitions = cast("list[dict[str, object]]", source["entities"])
    second = deepcopy(definitions[0])
    second["key"] = "OtherPipelineExample"
    definitions.append(second)
    owners = cast("list[dict[str, object]]", source["pipelines"])
    duplicate = deepcopy(owners[0])
    duplicate["objectKey"] = second["key"]
    owners.append(duplicate)
    with pytest.raises(DefinitionError, match="globally unique"):
        ConfigurationBundle.parse(source)


def test_bundle_uses_strict_incoming_graph_and_graph_only_changes_digest() -> None:
    source = portable_bundle()
    before = ConfigurationBundle.parse(source)
    changed = before.payload()
    owner_model(changed)["name"] = "Renamed owner"
    assert ConfigurationBundle.parse(changed).digest != before.digest
    model = owner_model(source)
    stages = cast("list[dict[str, object]]", model["stages"])
    final = next(item for item in stages if item["role"] == "success")
    edge = cast("list[dict[str, object]]", model["transitions"])[0]
    edge["fromStageId"] = final["id"]
    with pytest.raises(ValueValidationError, match="Final stages"):
        ConfigurationBundle.parse(source)


@pytest.mark.parametrize("revision", ["short", "A" * 64, 123])
def test_pipeline_policy_revision_shape_is_validated(revision: object) -> None:
    with pytest.raises(DefinitionError, match="policy revision"):
        normalize_config(
            "enum",
            {
                "options": ["new"],
                "pipelineRole": "status",
                "pipelinePolicyRevision": revision,
            },
        )


def test_policy_revision_only_belongs_to_pipeline_status() -> None:
    marker = "0" * 64
    assert (
        normalize_config(
            "enum",
            {
                "options": ["new"],
                "pipelineRole": "status",
                "pipelinePolicyRevision": marker,
            },
        )["pipelinePolicyRevision"]
        == marker
    )
    with pytest.raises(DefinitionError, match="policy revision"):
        normalize_config(
            "short_text", {"pipelineRole": "model", "pipelinePolicyRevision": marker}
        )
