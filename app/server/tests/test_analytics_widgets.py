from copy import deepcopy
from datetime import datetime, timedelta
from typing import cast
from uuid import uuid4
from zoneinfo import ZoneInfo

import pytest

from mp_crm.presentation.analytics import validate_analytics, validate_dashboard
from mp_crm.presentation.pipeline_metric import PipelineMetricSpec
from mp_crm.presentation.preferences import (
    PreferenceState,
    prepare_preferences,
    validate_preferences,
)
from mp_crm.presentation.task_metrics import periods
from mp_crm.records.errors import RecordError


def dashboard() -> dict[str, object]:
    return {
        "tabs": [
            {
                "id": "main",
                "title": "Основное",
                "widgets": [
                    {
                        "id": "income",
                        "title": "Доход",
                        "kind": "analytics",
                        "x": 0,
                        "y": 0.5,
                        "width": 6,
                        "height": 2,
                        "analytics": {
                            "type": "metric",
                            "objectKey": "Client",
                            "aggregate": "sum",
                            "field": "amount",
                            "filters": [],
                        },
                    }
                ],
            }
        ],
        "startTab": "main",
        "filters": {"Client": [{"field": "amount", "op": "gt", "value": "0"}]},
    }


@pytest.mark.parametrize("chart", ["bar", "column", "line", "donut"])
@pytest.mark.parametrize("legend", ["hover", "below"])
def test_chart_and_legend_roundtrip(chart: str, legend: str) -> None:
    value = dashboard()
    tab = cast("list[dict[str, object]]", value["tabs"])[0]
    widget = cast("list[dict[str, object]]", tab["widgets"])[0]
    widget["analytics"] = {
        "type": "chart",
        "objectKey": "Client",
        "groupBy": "name",
        "chart": chart,
        "legend": legend,
    }
    saved = validate_preferences({"dashboard": value})
    assert prepare_preferences(PreferenceState(1, saved)).values["dashboard"] == value


def test_chart_rejects_unknown_legend() -> None:
    with pytest.raises(RecordError, match="legend"):
        validate_analytics(
            {
                "type": "chart",
                "objectKey": "Client",
                "groupBy": "name",
                "legend": "side",
            }
        )


@pytest.mark.parametrize("height", [0.5, 1.5, 2.5, 3.5])
def test_analytics_half_units_and_text_color_roundtrip_in_preferences(
    height: float,
) -> None:
    value = dashboard()
    tab = cast("list[dict[str, object]]", value["tabs"])[0]
    widget = cast("list[dict[str, object]]", tab["widgets"])[0]
    widget["height"] = height
    cast("dict[str, object]", widget["analytics"])["textColor"] = "#aB12Ef"
    saved = validate_preferences({"dashboard": value})
    assert prepare_preferences(PreferenceState(1, saved)).values["dashboard"] == value


@pytest.mark.parametrize("height", [0.25, 1.25, 2.75, True])
def test_analytics_rejects_non_half_unit_heights(height: object) -> None:
    value = dashboard()
    tab = cast("list[dict[str, object]]", value["tabs"])[0]
    cast("list[dict[str, object]]", tab["widgets"])[0]["height"] = height
    with pytest.raises(RecordError):
        validate_dashboard(value)


@pytest.mark.parametrize("color", ["red", "#abc", "#12345g", "#12345678", "", None])
def test_analytics_rejects_invalid_text_colors(color: object) -> None:
    with pytest.raises(RecordError, match="color"):
        validate_analytics(
            {"type": "metric", "objectKey": "Client", "textColor": color}
        )


def test_dashboard_uses_private_preference_resource_and_survives_preparation() -> None:
    value = dashboard()
    saved = validate_preferences({"dashboard": value})
    saved_version = 4
    prepared = prepare_preferences(PreferenceState(saved_version, saved))
    assert prepared.values["dashboard"] == value
    assert prepared.version == saved_version
    assert not prepared.recovered


@pytest.mark.parametrize(
    "bad",
    [
        {"tabs": []},
        {"startTab": "unknown"},
        {
            "tabs": [
                {
                    "id": "main",
                    "title": "A",
                    "widgets": [
                        {
                            "id": "bad",
                            "kind": "script",
                            "x": 0,
                            "y": 0,
                            "width": 12,
                            "height": 2,
                        }
                    ],
                }
            ]
        },
    ],
)
def test_dashboard_invalid_write_is_rejected_and_damaged_read_recovers(
    bad: dict[str, object],
) -> None:
    value = dashboard() | bad
    with pytest.raises(RecordError):
        validate_dashboard(value)
    prepared = prepare_preferences(PreferenceState(1, {"dashboard": value}))
    assert "dashboard" not in prepared.values
    assert prepared.recovered == ("dashboard",)


def test_dashboard_does_not_mutate_published_preferences() -> None:
    source = dashboard()
    before = deepcopy(source)
    validate_dashboard(source)
    assert source == before


def test_pipeline_cohort_requires_explicit_zone_and_valid_exclusive_bounds() -> None:
    source = {"operation": "transition_count", "pipelineId": str(uuid4())}
    value = PipelineMetricSpec.model_validate(
        source | {"from": "2026-10-10T03:00:00+03:00", "to": "2026-10-11T00:00:00Z"}
    )
    assert value.from_at is not None
    assert value.from_at.isoformat() == "2026-10-10T00:00:00+00:00"
    for interval in (
        {"from": "2026-10-10T00:00:00"},
        {"from": "2026-10-10T00:00:00Z", "to": "2026-10-10T00:00:00Z"},
    ):
        with pytest.raises(RecordError):
            PipelineMetricSpec.model_validate(source | interval)


def test_metric_days_follow_local_midnight_through_dst_and_clip_the_period() -> None:
    zone = ZoneInfo("Europe/Berlin")
    start = datetime.fromisoformat("2027-03-27T12:00:00+00:00")
    end = datetime.fromisoformat("2027-03-29T01:00:00+00:00")
    groups = periods(start, end, "day", zone)
    assert groups[0][1] == start
    assert groups[-1][2] == end
    assert [day.isoformat() for day, _, _ in groups] == [
        "2027-03-27",
        "2027-03-28",
        "2027-03-29",
    ]
    assert groups[1][2] - groups[1][1] == timedelta(hours=23)
