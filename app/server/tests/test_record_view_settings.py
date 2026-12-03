"""Global metadata rules and private preferences have separate bounded contracts."""

from __future__ import annotations

from typing import cast

import pytest

from mp_crm.presentation.entity_ui import entity_ui
from mp_crm.presentation.preferences import validate_preferences
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import RecordError
from tests.presentation_support import document


def _with_coloring(value: dict[str, object]) -> dict[str, object]:
    source = document()
    ui = cast("dict[str, object]", source["ui"])
    views = cast("dict[str, object]", ui["recordViews"])
    views["table"] = {"enabled": True, "coloring": value}
    return source


def test_coloring_accepts_existing_nested_filter_contract() -> None:
    source = _with_coloring(
        {
            "mode": "conditions",
            "rules": [
                {
                    "color": "#AABBCC",
                    "filters": [
                        {
                            "logic": "or",
                            "filters": [
                                {"field": "status", "op": "eq", "value": "todo"},
                                {"field": "amount", "op": "gt", "value": "100.00"},
                            ],
                        }
                    ],
                }
            ],
        }
    )
    spec = entity_ui(parse_definition(source)).table_coloring
    assert spec is not None
    assert spec.rules[0].color == "#aabbcc"


@pytest.mark.parametrize(
    "coloring",
    cast(
        "list[dict[str, object]]",
        [
            {"mode": "field", "field": "amount"},
            {"mode": "conditions", "rules": [{"color": "red", "filters": []}]},
            {"mode": "conditions", "rules": [{"color": "#aabbcc", "filters": []}]},
            {
                "mode": "conditions",
                "rules": [
                    {
                        "color": "#aabbcc",
                        "filters": [{"field": "missing", "op": "is_null"}],
                    }
                ],
            },
            {
                "mode": "conditions",
                "rules": [
                    {
                        "color": "#aabbcc",
                        "filters": [{"field": "status", "op": "is_null"}],
                    }
                ]
                * 17,
            },
        ],
    ),
)
def test_invalid_global_colors_are_rejected(coloring: dict[str, object]) -> None:
    with pytest.raises(RecordError):
        parse_definition(_with_coloring(coloring))


def test_private_object_preferences_round_trip_without_losing_appearance() -> None:
    settings = {
        "columns": ["amount", "status"],
        "columnOrder": ["status", "name", "amount"],
        "sort": {"field": "amount", "direction": "desc"},
        "widths": {"amount": 320},
        "rowHeight": "large",
    }
    saved = validate_preferences(
        {"records": {"PresentationTask": settings}, "accentColor": "#123456"}
    )
    assert saved["records"] == {"PresentationTask": settings}
    assert saved["accentColor"] == "#123456"


def test_task_metric_filters_are_independent_private_preset_references() -> None:
    presets = {"overdue": "e693327d-5183-4c8f-ac1e-dbe6505cd6d4", "completed": None}
    settings = {"Task": {"metricPresets": presets, "favoriteOverdue": False}}
    assert validate_preferences({"records": settings})["records"] == settings
    with pytest.raises(RecordError):
        validate_preferences(
            {"records": {"Task": {"metricPresets": {"blocked": "invalid"}}}}
        )


@pytest.mark.parametrize(
    "settings",
    [
        {"widths": {"amount": True}},
        {"widths": {"amount": 79}},
        {"widths": {"amount": 1601}},
        {"columns": ["status", "status"]},
        {"columnOrder": ["name", 2]},
        {"rowHeight": "adaptive"},
        {"favoriteOverdue": 1},
        {"sort": {"field": "name", "direction": "sideways"}},
        {"coloring": {"mode": "field", "field": "status"}},
    ],
)
def test_user_preferences_cannot_store_invalid_or_global_settings(
    settings: dict[str, object],
) -> None:
    with pytest.raises(RecordError):
        validate_preferences({"records": {"PresentationTask": settings}})


@pytest.mark.parametrize("operation", ["sum", "avg", "min", "max", "count"])
def test_kanban_aggregate_operations_share_metadata_contract(operation: str) -> None:
    source = document()
    ui = cast("dict[str, object]", source["ui"])
    views = cast("dict[str, object]", ui["recordViews"])
    kanban = cast("dict[str, object]", views["kanban"])
    kanban["aggregate"] = {"operation": operation, "field": "amount"}
    spec = entity_ui(parse_definition(source)).kanban
    assert spec is not None
    assert spec.aggregate_operation == operation
