"""Deterministic, reversible record layout projection; never writes storage."""

from __future__ import annotations

from typing import TYPE_CHECKING, cast

from mp_crm.presentation.card_layouts import (
    CARD_LAYOUT_FORMAT_VERSION,
    migrate_card_variants,
)
from mp_crm.presentation.layouts import (
    CARD_KINDS,
    MOBILE_KINDS,
    WIDGET_LAYOUT_FORMAT_VERSION,
    LayoutDocument,
    normalize_layout,
    parse_layout,
)
from mp_crm.presentation.parsing import unique_node_key

if TYPE_CHECKING:
    from collections.abc import Sequence

    from mp_crm.records.models import FieldDefinition, ObjectDefinition


def _fields(source: dict[str, object]) -> list[str]:
    if "fields" in source:
        return cast("list[str]", source["fields"])
    result: list[str] = []
    for block in cast("list[dict[str, object]]", source.get("blocks", [])):
        for row in cast("list[dict[str, object]]", block["rows"]):
            for column in cast("list[dict[str, object]]", row["columns"]):
                result.extend(cast("list[str]", column["fields"]))
    result.extend(cast("list[str]", source.get("sidebar", [])))
    return result


def migrate_record_layout(
    detail: LayoutDocument,
    sources: Sequence[LayoutDocument],
    definition: ObjectDefinition,
) -> LayoutDocument:
    original = detail.payload()
    if original.get("formatVersion") == CARD_LAYOUT_FORMAT_VERSION:
        return parse_layout(original, definition)
    if original.get("formatVersion") == WIDGET_LAYOUT_FORMAT_VERSION:
        return parse_layout(migrate_card_variants(_main_group(original)), definition)
    normalized = normalize_layout(original)
    fields = {field.key: field for field in definition.fields}
    tabs: list[dict[str, object]] = []
    next_id = 0
    used = set(cast("list[str]", normalized.get("sidebar", [])))
    for index, block in enumerate(
        cast("list[dict[str, object]]", normalized.get("blocks", []))
    ):
        widgets, next_id = _block_widgets(block, fields, next_id)
        used.update(str(widget["field"]) for widget in widgets)
        tab: dict[str, object] = {"id": f"tab-{index}", "widgets": widgets}
        for name in ("title", "titleKey"):
            if name in block:
                tab[name] = block[name]
        tabs.append(tab)
    if not tabs:
        tabs.append({"id": "tab-0", "widgets": []})
    left = list(cast("list[str]", normalized.get("sidebar", [])))
    legacy = [
        source.payload()
        for source in sources
        if source.kind in CARD_KINDS | MOBILE_KINDS
        and source.payload().get("formatVersion") in (2, 3)
    ]
    for key in [key for source in legacy for key in _fields(source)]:
        if key not in used:
            left.append(key)
            used.add(key)
    return parse_layout(
        migrate_card_variants(
            _main_group(
                {
                    "formatVersion": 4,
                    "entity": detail.entity,
                    "kind": "detail",
                    "left": left,
                    "tabs": tabs,
                    "startTab": tabs[0]["id"],
                    "legacyLayouts": legacy,
                }
            )
        ),
        definition,
    )


def _main_group(source: dict[str, object]) -> dict[str, object]:
    """Explicit upgrade of the supported first widget format; no field repacking."""
    if "main" in source:
        return source
    ids: set[str] = set()

    def collect(raw: object) -> None:
        if isinstance(raw, dict):
            for key, value in cast("dict[str, object]", raw).items():
                if key == "id" and isinstance(value, str):
                    ids.add(value)
                elif key != "legacyLayouts":
                    collect(value)
        elif isinstance(raw, list):
            for value in cast("list[object]", raw):
                collect(value)

    collect(source)
    left = cast("list[str]", source.pop("left", []))
    source["main"] = {
        "id": unique_node_key(ids, "main-fixed"),
        "kind": "group",
        "x": 0,
        "y": 0,
        "width": 12,
        "height": 1,
        "children": [
            {
                "id": unique_node_key(ids, f"main-field-{index}"),
                "kind": "field",
                "field": key,
                "x": 0,
                "y": index,
                "width": 12,
                "height": 1,
            }
            for index, key in enumerate(left)
        ],
    }
    source["leftWidgets"] = []
    return source


def _block_widgets(
    block: dict[str, object], fields: dict[str, FieldDefinition], next_id: int
) -> tuple[list[dict[str, object]], int]:
    widgets: list[dict[str, object]] = []
    y = 0
    for row in cast("list[dict[str, object]]", block["rows"]):
        columns = cast("list[dict[str, object]]", row["columns"])
        total = sum(cast("int", column.get("width", 1)) for column in columns)
        weight = 0
        x = 0
        row_height = 1
        for column_index, column in enumerate(columns):
            weight += cast("int", column.get("width", 1))
            end = (
                12
                if column_index == len(columns) - 1
                else max(
                    x + 1,
                    min(12 - len(columns) + column_index + 1, weight * 12 // total),
                )
            )
            column_y = y
            for key in cast("list[str]", column["fields"]):
                field = fields.get(key)
                kind = field.type if field else ""
                height = (
                    3
                    if kind
                    in {
                        "string_array",
                        "multi_url",
                        "multi_email",
                        "multi_phone",
                        "multi_enum",
                        "relation_many",
                        "attachments",
                        "rich_text",
                        "long_text",
                    }
                    else 2
                    if kind == "relation"
                    else 1
                )
                widgets.append(
                    {
                        "id": f"widget-{next_id}",
                        "kind": "field",
                        "field": key,
                        "x": x,
                        "y": column_y,
                        "width": end - x,
                        "height": height,
                    }
                )
                next_id += 1
                column_y += height
            row_height = max(row_height, column_y - y)
            x = end
        y += row_height
    return widgets, next_id
