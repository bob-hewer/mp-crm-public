"""Bounded analytics definitions shared by dashboard and record placements."""

import re
from collections.abc import Callable
from uuid import UUID

from pydantic import ValidationError

from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.presentation.parsing import (
    NODE_KEY,
    OBJECT_KEY,
    array,
    field_key,
    mapping,
    text,
)
from mp_crm.presentation.pipeline_metric import PipelineMetricSpec
from mp_crm.records.errors import fail_value

MAX_GROUPS = 100
GRID_COLUMNS = 12
MAX_ANALYTICS_PATH_PARTS = 2

AGGREGATES = frozenset({"count", "sum", "avg", "min", "max"})


def validate_analytics(
    raw: object, *, record_column: Callable[[str, object], None] | None = None
) -> dict[str, object]:
    value = mapping(
        raw,
        {
            "type",
            "objectKey",
            "aggregate",
            "field",
            "groupBy",
            "chart",
            "legend",
            "presetId",
            "filters",
            "columns",
            "relationField",
            "pipelineMetric",
            "textColor",
            "alignment",
        },
        "analytics widget",
    )
    if value.get("type") not in {"metric", "chart", "records", "activity"}:
        fail_value("Unknown analytics widget")
    _validate_style(value)
    object_key = text(value.get("objectKey"), "widget object", maximum=63)
    if not OBJECT_KEY.fullmatch(object_key):
        fail_value("Invalid analytics object")
    if value.get("aggregate", "count") not in AGGREGATES:
        fail_value("Unsupported aggregate")
    _validate_paths(value)
    _validate_measure(value)
    if "presetId" in value:
        try:
            UUID(str(value["presetId"]))
        except ValueError:
            fail_value("Invalid filter preset identifier")
    array(value.get("filters", []), "widget filters", 20)
    for column in array(value.get("columns", []), "widget columns", 100):
        if value["type"] == "records" and record_column is not None:
            record_column(object_key, column)
        else:
            field_key(column)
    return value


def _validate_paths(value: dict[str, object]) -> None:
    for key in ("field", "groupBy"):
        if key in value:
            segments = text(value[key], key, maximum=127).split(".")
            if len(segments) > MAX_ANALYTICS_PATH_PARTS:
                fail_value("Analytics fields support one relation hop")
            for segment in segments:
                field_key(segment)
    if "relationField" in value:
        field_key(value["relationField"])


def _validate_style(value: dict[str, object]) -> None:
    if "textColor" in value and (
        not isinstance(value["textColor"], str)
        or re.fullmatch(r"#[a-fA-F0-9]{6}", value["textColor"]) is None
    ):
        fail_value("Widget text color must be a six-digit hex color")
    if "alignment" in value and value["alignment"] not in ("left", "center", "right"):
        fail_value("Invalid metric alignment")
    if value.get("legend", "hover") not in ("hover", "below"):
        fail_value("Invalid chart legend")
    if value.get("chart", "bar") not in {"bar", "column", "donut", "line"}:
        fail_value("Unsupported chart")


def _validate_measure(value: dict[str, object]) -> None:
    if "pipelineMetric" in value:
        try:
            PipelineMetricSpec.model_validate(value["pipelineMetric"])
        except ValidationError:
            fail_value("Invalid pipeline metric settings")
    if (
        "pipelineMetric" not in value
        and value.get("aggregate", "count") != "count"
        and not value.get("field")
    ):
        fail_value("This aggregate requires a field")
    if (
        "pipelineMetric" not in value
        and value.get("type") == "chart"
        and not value.get("groupBy")
    ):
        fail_value("Charts require a grouping field")


def validate_dashboard(raw: object) -> None:
    value = mapping(raw, {"tabs", "startTab", "filters"}, "dashboard")
    tabs = array(value.get("tabs"), "dashboard tabs", 50)
    if not tabs:
        fail_value("Dashboard requires a tab")
    ids: set[str] = set()
    tab_ids: set[str] = set()
    for item in tabs:
        tab = mapping(item, {"id", "title", "widgets"}, "dashboard tab")
        key = text(tab.get("id"), "tab id", maximum=63)
        if key in ids or not NODE_KEY.fullmatch(key):
            fail_value("Duplicate dashboard identity")
        ids.add(key)
        tab_ids.add(key)
        text(tab.get("title"), "tab title", maximum=200)
        rectangles: list[tuple[float, float, float, float]] = []
        for placement in array(tab.get("widgets"), "dashboard widgets", 100):
            widget = mapping(
                placement,
                {
                    "id",
                    "kind",
                    "title",
                    "x",
                    "y",
                    "width",
                    "height",
                    "analytics",
                    "hideTitle",
                },
                "dashboard widget",
            )
            widget_id = text(widget.get("id"), "widget id", maximum=63)
            if (
                widget_id in ids
                or not NODE_KEY.fullmatch(widget_id)
                or widget.get("kind") != "analytics"
            ):
                fail_value("Invalid dashboard widget identity or kind")
            ids.add(widget_id)
            text(widget.get("title", ""), "widget title", minimum=0, maximum=200)
            if "hideTitle" in widget and not isinstance(widget["hideTitle"], bool):
                fail_value("Invalid title visibility")
            rectangle = _rectangle(widget)
            x, y, width, height = rectangle
            if any(
                x < a + c and x + width > a and y < b + d and y + height > b
                for a, b, c, d in rectangles
            ):
                fail_value("Overlapping dashboard widgets")
            rectangles.append(rectangle)
            validate_analytics(widget.get("analytics"))
    if value.get("startTab") not in tab_ids:
        fail_value("Starting dashboard tab must exist")
    _validate_global_filters(value.get("filters", {}))


def _validate_global_filters(raw: object) -> None:
    filters = raw
    if not is_string_object(filters) or len(filters) > MAX_GROUPS:
        fail_value("Invalid dashboard filters")
    for key, conditions in filters.items():
        if not OBJECT_KEY.fullmatch(key):
            fail_value("Invalid global filter object")
        array(conditions, "dashboard filters", 20)


def _rectangle(widget: dict[str, object]) -> tuple[float, float, float, float]:
    coordinates: list[float] = []
    for name, minimum, maximum in (
        ("x", 0, 11),
        ("y", 0, 9999),
        ("width", 1, 12),
        ("height", 0.5, 100),
    ):
        number = widget.get(name)
        step = 2 if name in {"y", "height"} else 1
        if (
            isinstance(number, bool)
            or not isinstance(number, (int, float))
            or not minimum <= number <= maximum
            or number * step != int(number * step)
        ):
            fail_value("Invalid dashboard geometry")
        coordinates.append(float(number))
    x, y, width, height = coordinates
    if x + width > GRID_COLUMNS:
        fail_value("Widget exceeds dashboard grid")
    return x, y, width, height
