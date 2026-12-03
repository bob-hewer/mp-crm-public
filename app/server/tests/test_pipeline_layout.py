"""Pipeline entry timestamps are data requirements, not mandatory placements."""

import json
from typing import cast

import pytest

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.configuration.bundle import ConfigurationBundle
from mp_crm.pipelines.metadata import default_pipeline, project_definition
from mp_crm.pipelines.models import PipelineConfiguration
from mp_crm.presentation.layouts import default_layout, parse_layout
from mp_crm.presentation.table_queries import TableQueries
from mp_crm.presentation.widget_migration import migrate_record_layout
from mp_crm.records.definitions import parse_definition
from mp_crm.records.models import ObjectDefinition
from tests.test_pipelines import document
from tests.value_assertions import nested_value, object_items, object_value
from tests.workspace_access_support import crm_policy


def pipeline_definition(
    entered_at: str,
) -> tuple[ObjectDefinition, PipelineConfiguration]:
    definition = parse_definition(document())
    config = PipelineConfiguration(
        enteredAtField=entered_at,
        pipelines=(default_pipeline(definition, "status"),),
    )
    return parse_definition(project_definition(definition, config)), config


def placed_fields(layout: dict[str, object]) -> list[str]:
    result = cast("list[str]", layout.get("fields", [])) + cast(
        "list[str]", layout.get("sidebar", [])
    )
    for block in object_items(layout.get("blocks", [])):
        for row in object_items(block["rows"]):
            for column in object_items(row["columns"]):
                result.extend(cast("list[str]", column["fields"]))
    if "main" in layout:
        result.extend(
            str(widget["field"])
            for widget in object_items(object_value(layout["main"])["children"])
        )
    for tab in object_items(layout.get("tabs", [])):
        result.extend(str(widget["field"]) for widget in object_items(tab["widgets"]))
    return result


@pytest.mark.parametrize("entered_at", ["stageEnteredAt", "statusChangedAt"])
@pytest.mark.parametrize(
    "kind",
    ["create", "detail", "compact", "mobile_create", "mobile_detail", "list"],
)
def test_pipeline_entry_time_is_not_placed_by_default(
    entered_at: str, kind: str
) -> None:
    definition, _ = pipeline_definition(entered_at)
    layout = default_layout(definition, kind)

    assert entered_at not in placed_fields(layout.payload())
    assert "name" in placed_fields(layout.payload())
    assert definition.field(entered_at).required
    assert definition.field(entered_at).editability == "read_only"
    assert nested_value(
        json.loads(definition.snapshot), "fields", "stageDuration", "formula"
    ) == {
        "enabled": True,
        "expression": f"elapsedSeconds({entered_at})",
    }


@pytest.mark.parametrize("entered_at", ["stageEnteredAt", "statusChangedAt"])
def test_pipeline_entry_time_removal_survives_configuration_roundtrip(
    entered_at: str,
) -> None:
    definition, config = pipeline_definition(entered_at)
    explicit: dict[str, object] = {
        "formatVersion": 4,
        "entity": definition.key,
        "kind": "detail",
        "main": {
            "id": "main",
            "kind": "group",
            "x": 0,
            "y": 0,
            "width": 12,
            "height": 1,
            "children": [
                {
                    "id": "entry-time",
                    "kind": "field",
                    "field": entered_at,
                    "x": 0,
                    "y": 0,
                    "width": 12,
                    "height": 1,
                }
            ],
        },
        "tabs": [{"id": "details", "widgets": []}],
        "startTab": "details",
    }
    saved = parse_layout(explicit, definition)
    assert entered_at in placed_fields(saved.payload())
    removed = saved.payload()
    main = object_value(removed["main"])
    main["children"] = [
        widget
        for widget in object_items(main["children"])
        if widget["field"] != entered_at
    ]
    bundle = ConfigurationBundle.parse(
        {
            "formatVersion": 3,
            "entities": [json.loads(definition.snapshot)],
            "catalogs": [],
            "pipelines": [
                {
                    "objectKey": definition.key,
                    "configuration": config.model_dump(mode="json", by_alias=True),
                }
            ],
            "layouts": [removed],
            "navigation": None,
            "translations": {},
        }
    )
    reloaded = ConfigurationBundle.parse(json.loads(bundle.source)).payload()
    layout = object_items(reloaded["layouts"])[0]

    assert entered_at not in placed_fields(layout)
    assert {"name", "status", "pipeline"} <= set(placed_fields(layout))
    assert object_items(reloaded["entities"])[0] == json.loads(definition.snapshot)


@pytest.mark.parametrize("entered_at", ["stageEnteredAt", "statusChangedAt"])
def test_pipeline_entry_time_explicit_legacy_placement_is_preserved(
    entered_at: str,
) -> None:
    definition, _ = pipeline_definition(entered_at)
    legacy = parse_layout(
        {
            "formatVersion": 3,
            "entity": definition.key,
            "kind": "detail",
            "sidebar": [entered_at],
            "blocks": [],
        },
        definition,
    )
    migrated = migrate_record_layout(legacy, [legacy], definition)
    assert entered_at in placed_fields(migrated.payload())
    assert parse_layout(migrated.payload(), definition) == migrated


def test_table_loads_managed_stage_indicators_for_older_column_preferences() -> None:
    definition, config = pipeline_definition("arrival")
    decision = RecordDecision(definition, crm_policy(1, ()), administrator=True)
    projected = TableQueries._display_fields(  # pyright: ignore[reportPrivateUsage]  # noqa: SLF001
        {"blocks": []}, decision
    )
    assert config.entered_at_field in projected
    assert config.duration_field in projected
