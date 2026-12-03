"""Card navigation and explicit row placement; independent of board grid geometry."""

from __future__ import annotations

from copy import deepcopy
from typing import cast

from mp_crm.presentation.parsing import (
    NODE_KEY,
    array,
    integer,
    mapping,
    text,
    unique_node_key,
)
from mp_crm.records.errors import fail_definition

CARD_LAYOUT_FORMAT_VERSION = 5
STANDARD_CARD_UNITS = 4
FULL_CARD_UNITS = 8
MAX_ROW_WIDGETS = 4
# A pair of independently authored v5 variants can have disjoint sections.
MAX_CARD_SECTIONS = 102
MAX_CARD_TABS = 100
MAX_CARD_PLACEMENTS = 1000
DEFAULT_FIELD_UNITS = 2
LINEAR_FIELD_HEIGHT = 0.5
CARD_SERVICES = (
    "tasks",
    "subtasks",
    "dependencies",
    "bookingAccess",
    "resourceLoad",
    "resources",
    "files",
    "history",
)
VARIANT_KEYS = {
    "main",
    "leftWidgets",
    "tabs",
    "startTab",
    "cardTabs",
    "startCardTab",
    "taskListTemplates",
}


def _widgets(section: dict[str, object]) -> list[dict[str, object]]:
    return cast("list[dict[str, object]]", section.get("widgets", []))


def _collect_ids(raw: object, ids: set[str]) -> None:
    if isinstance(raw, dict):
        for key, value in cast("dict[str, object]", raw).items():
            if key == "id" and isinstance(value, str):
                ids.add(value)
            elif key != "legacyLayouts":
                _collect_ids(value, ids)
    elif isinstance(raw, list):
        for value in cast("list[object]", raw):
            _collect_ids(value, ids)


def _minimum_width(widget: dict[str, object]) -> int:
    if widget["kind"] == "group":
        return 3
    return STANDARD_CARD_UNITS if widget["kind"] == "relation" else 1


def _migrate_rows(section: dict[str, object], ids: set[str]) -> None:
    rows: list[dict[str, object]] = []
    coordinates: dict[float, list[dict[str, object]]] = {}
    ordered = sorted(
        _widgets(section),
        key=lambda item: (
            float(str(item["y"])),
            int(str(item["x"])),
            str(item["id"]),
        ),
    )
    for widget in ordered:
        coordinates.setdefault(float(str(widget["y"])), []).append(widget)

    def row() -> dict[str, object]:
        hint = f"row-{section['id']}-{len(rows)}"
        return {"id": unique_node_key(ids, hint), "widgetIds": []}

    for items in coordinates.values():
        current = row()
        occupied = 0
        for widget in items:
            minimum = _minimum_width(widget)
            placed = cast("list[str]", current["widgetIds"])
            if (
                len(placed) == MAX_ROW_WIDGETS
                or occupied + minimum > STANDARD_CARD_UNITS
            ):
                rows.append(current)
                current = row()
                placed = cast("list[str]", current["widgetIds"])
                occupied = 0
            units = min(
                STANDARD_CARD_UNITS
                if widget["kind"] in {"group", "relation"}
                else DEFAULT_FIELD_UNITS,
                STANDARD_CARD_UNITS - occupied,
            )
            widget["widthUnits"] = units
            if widget["kind"] == "field" and widget["height"] == LINEAR_FIELD_HEIGHT:
                widget["height"] = 1
            occupied += units
            placed.append(str(widget["id"]))
        rows.append(current)
    section["rows"] = rows


def migrate_card_variants(source: dict[str, object]) -> dict[str, object]:
    """A pure, lossless upgrade. Existing header placements remain unchanged."""
    result = deepcopy(source)
    if source.get("formatVersion") == CARD_LAYOUT_FORMAT_VERSION:
        return result
    sections = cast("list[dict[str, object]]", result["tabs"])
    ids: set[str] = set()
    _collect_ids(result, ids)
    left = cast("list[dict[str, object]]", result.get("leftWidgets", []))
    if left:
        sections.insert(
            0,
            {
                "id": unique_node_key(ids, "additional-section"),
                "titleKey": "details",
                "widgets": left,
            },
        )
    result["leftWidgets"] = []
    for section in sections:
        _migrate_rows(section, ids)
    tab_id = unique_node_key(ids, "main-tab")
    result["cardTabs"] = [
        {
            "id": tab_id,
            "titleKey": "main",
            "sectionIds": [section["id"] for section in sections],
            "services": list(CARD_SERVICES),
        }
    ]
    result["startCardTab"] = tab_id
    result["formatVersion"] = CARD_LAYOUT_FORMAT_VERSION
    result["fullLayout"] = {
        key: deepcopy(result[key]) for key in VARIANT_KEYS if key in result
    }
    return result


def _node_id(value: object, name: str, ids: set[str]) -> str:
    node_id = text(value, name, maximum=63)
    if not NODE_KEY.fullmatch(node_id) or node_id in ids:
        fail_definition(f"Invalid or duplicate {name}")
    ids.add(node_id)
    return node_id


def _validate_tab_references(
    tab: dict[str, object],
    sections: set[str],
    used: set[str],
    services: set[str],
) -> None:
    for section_id in array(tab.get("sectionIds"), "card sections", MAX_CARD_SECTIONS):
        if (
            not isinstance(section_id, str)
            or section_id not in sections
            or section_id in used
        ):
            fail_definition("Invalid card tab section reference")
        used.add(section_id)
    for service in array(tab.get("services", []), "card services", len(CARD_SERVICES)):
        if (
            not isinstance(service, str)
            or service not in CARD_SERVICES
            or service in services
        ):
            fail_definition("Invalid or duplicate card service")
        services.add(service)


def _validate_card_tabs(value: dict[str, object], section_ids: set[str]) -> None:
    tabs = array(value.get("cardTabs"), "card tabs", MAX_CARD_TABS)
    if not tabs:
        fail_definition("Card layout requires at least one tab")
    used: set[str] = set()
    services: set[str] = set()
    tab_ids: set[str] = set()
    for raw in tabs:
        tab = mapping(
            raw, {"id", "title", "titleKey", "sectionIds", "services"}, "card tab"
        )
        _node_id(tab.get("id"), "card tab ID", tab_ids)
        for name in ("title", "titleKey"):
            if name in tab:
                text(tab[name], name, minimum=0 if name == "title" else 3, maximum=200)
        _validate_tab_references(tab, section_ids, used, services)
    if used != section_ids or value.get("startCardTab") not in tab_ids:
        fail_definition(
            "Every section must belong to a card tab and the starting tab must exist"
        )


def _row_width(
    raw: object, widgets: dict[str, dict[str, object]], used: set[str]
) -> int:
    width = 0
    for widget_id in array(raw, "row widgets", MAX_ROW_WIDGETS):
        if (
            not isinstance(widget_id, str)
            or widget_id not in widgets
            or widget_id in used
        ):
            fail_definition("Invalid card row widget reference")
        used.add(widget_id)
        widget = widgets[widget_id]
        minimum = _minimum_width(widget)
        width += integer(
            widget.get(
                "widthUnits",
                STANDARD_CARD_UNITS
                if widget["kind"] in {"group", "relation"}
                else DEFAULT_FIELD_UNITS,
            ),
            "card width units",
            minimum,
            FULL_CARD_UNITS,
        )
        if widget["kind"] == "field" and widget["height"] == LINEAR_FIELD_HEIGHT:
            fail_definition("Linear fields require a field group")
    return width


def validate_card_structure(value: dict[str, object], capacity: int) -> None:
    """Validate references and row budgets after ordinary widget/field validation."""
    sections = cast("list[dict[str, object]]", value["tabs"])
    _validate_card_tabs(value, {str(section["id"]) for section in sections})
    row_ids: set[str] = set()
    for section in sections:
        widgets = {str(widget["id"]): widget for widget in _widgets(section)}
        used: set[str] = set()
        for raw in array(section.get("rows"), "card rows", MAX_CARD_PLACEMENTS):
            row = mapping(raw, {"id", "widgetIds"}, "card row")
            _node_id(row.get("id"), "card row ID", row_ids)
            if _row_width(row.get("widgetIds"), widgets, used) > capacity:
                fail_definition("Card row exceeds the variant width")
        if used != set(widgets):
            fail_definition("Every widget must belong to a card row")


def project_card_rows(section: dict[str, object]) -> None:
    ids = {str(widget["id"]) for widget in _widgets(section)}
    for row in cast("list[dict[str, object]]", section.get("rows", [])):
        row["widgetIds"] = [
            key for key in cast("list[str]", row["widgetIds"]) if key in ids
        ]
