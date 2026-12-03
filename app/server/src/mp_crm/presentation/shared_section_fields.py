"""Canonical placement of direct fields in the two record card variants."""

from __future__ import annotations

from collections import deque
from typing import cast

from mp_crm.presentation.card_layouts import (
    DEFAULT_FIELD_UNITS,
    FULL_CARD_UNITS,
    MAX_ROW_WIDGETS,
    STANDARD_CARD_UNITS,
)
from mp_crm.presentation.parsing import unique_node_key

type LayoutNode = dict[str, object]


def _children(parent: LayoutNode, key: str) -> list[LayoutNode]:
    return cast("list[LayoutNode]", parent[key])


def _placed_fields(widgets: list[LayoutNode]) -> set[str]:
    fields: set[str] = set()
    for widget in widgets:
        if widget["kind"] == "field":
            fields.add(str(widget["field"]))
        elif widget["kind"] == "group":
            fields.update(_placed_fields(_children(widget, "children")))
    return fields


def _direct_fields(section: LayoutNode) -> list[LayoutNode]:
    widgets = {widget["id"]: widget for widget in _children(section, "widgets")}
    return [
        widgets[key]
        for row in _children(section, "rows")
        for key in cast("list[str]", row["widgetIds"])
        if widgets[key]["kind"] == "field"
    ]


def _fill_fields(
    source: LayoutNode, target: LayoutNode, capacity: int, ids: set[str]
) -> None:
    widgets = _children(target, "widgets")
    present = _placed_fields(widgets)
    missing = [
        widget for widget in _direct_fields(source) if widget["field"] not in present
    ]
    if not missing:
        return
    widths = {
        item["id"]: int(
            str(
                item.get(
                    "widthUnits",
                    STANDARD_CARD_UNITS
                    if item["kind"] in {"group", "relation"}
                    else DEFAULT_FIELD_UNITS,
                )
            )
        )
        for item in widgets
    }
    rows = _children(target, "rows")
    available = deque(
        cast("list[str]", row["widgetIds"])
        for row in rows
        if len(cast("list[str]", row["widgetIds"])) < MAX_ROW_WIDGETS
        and capacity - sum(widths[key] for key in cast("list[str]", row["widgetIds"]))
        >= DEFAULT_FIELD_UNITS
    )
    for item in missing:
        widget_id = unique_node_key(ids, str(item["id"]))
        if not available:
            placed: list[str] = []
            rows.append(
                {
                    "id": unique_node_key(ids, f"row-{target['id']}-{len(rows)}"),
                    "widgetIds": placed,
                }
            )
            available.append(placed)
        placed = available[0]
        widgets.append(
            {
                "id": widget_id,
                "kind": "field",
                "field": item["field"],
                "x": 0,
                "y": 0,
                "width": 6,
                "height": 1,
                "widthUnits": DEFAULT_FIELD_UNITS,
            }
        )
        placed.append(widget_id)
        widths[widget_id] = DEFAULT_FIELD_UNITS
        if (
            len(placed) == MAX_ROW_WIDGETS
            or capacity - sum(widths[key] for key in placed) < DEFAULT_FIELD_UNITS
        ):
            available.popleft()


def _missing_section(
    section: LayoutNode, source_tab: LayoutNode, target: LayoutNode
) -> None:
    tabs = _children(target, "cardTabs")
    tab = next((item for item in tabs if item["id"] == source_tab["id"]), None)
    if tab is None:
        tab = {
            key: value
            for key, value in source_tab.items()
            if key in {"id", "title", "titleKey"}
        }
        tab.update(sectionIds=[], services=[])
        tabs.append(tab)
    key = str(section["id"])
    cast("list[str]", tab["sectionIds"]).append(key)
    created = {
        key: value
        for key, value in section.items()
        if key in {"id", "title", "titleKey", "expandedOnOpen"}
    }
    created.update(widgets=[], rows=[])
    _children(target, "tabs").append(created)


def _variant_nodes(variant: LayoutNode) -> tuple[list[LayoutNode], list[LayoutNode]]:
    widgets = [cast("LayoutNode", variant["main"])] if "main" in variant else []
    widgets.extend(cast("list[LayoutNode]", variant.get("leftWidgets", [])))
    rows: list[LayoutNode] = []
    for section in _children(variant, "tabs"):
        widgets.extend(_children(section, "widgets"))
        rows.extend(_children(section, "rows"))
    for widget in widgets:
        widgets.extend(cast("list[LayoutNode]", widget.get("children", [])))
    return widgets, rows


def _node_ids(variant: LayoutNode) -> set[str]:
    widgets, rows = _variant_nodes(variant)
    return {
        str(node["id"])
        for group in (
            widgets,
            rows,
            _children(variant, "tabs"),
            _children(variant, "cardTabs"),
        )
        for node in group
    }


def _peer_sections(
    source: LayoutNode, target: LayoutNode
) -> list[tuple[LayoutNode, LayoutNode]]:
    known = {section["id"] for section in _children(target, "tabs")}
    missing = {
        section["id"]: section
        for section in _children(source, "tabs")
        if not section.get("independentFields") and section["id"] not in known
    }
    return [
        (tab, missing[key])
        for tab in _children(source, "cardTabs")
        for key in cast("list[str]", tab["sectionIds"])
        if key in missing
    ]


def _reserve_shared_ids(
    variants: tuple[LayoutNode, LayoutNode],
    peers: tuple[list[tuple[LayoutNode, LayoutNode]], ...],
) -> None:
    # Old versions validated tab, row and placement identities in separate namespaces.
    reserved_sections = {
        section["id"] for variant in variants for section in _children(variant, "tabs")
    }
    reserved = _node_ids(variants[0]) | _node_ids(variants[1])
    new_sections = {section["id"] for entries in peers for _, section in entries}
    existing_tabs = {
        tab["id"] for variant in variants for tab in _children(variant, "cardTabs")
    }
    new_tabs = {
        tab["id"]
        for variant, entries in zip(variants, peers, strict=True)
        for tab, _ in entries
        if tab["id"] not in {local["id"] for local in _children(variant, "cardTabs")}
    }
    conflicts = (new_tabs & reserved_sections) | (new_sections & existing_tabs)
    tab_names = {
        key: unique_node_key(reserved, "tab-" + key)
        for key in sorted(map(str, conflicts))
    }
    for variant in variants:
        for tab in _children(variant, "cardTabs"):
            old = str(tab["id"])
            if old in tab_names:
                tab["id"] = tab_names[old]
                if variant["startCardTab"] == old:
                    variant["startCardTab"] = tab_names[old]
    for variant, entries in zip(variants, peers, strict=True):
        protected = {node["id"] for pair in entries for node in pair}
        _rename_placements(variant, protected)


def _rename_placements(variant: LayoutNode, protected: set[object]) -> None:
    used = _node_ids(variant) | set(map(str, protected))
    widgets, rows = _variant_nodes(variant)
    renamed: dict[str, str] = {}
    for widget in widgets:
        old = str(widget["id"])
        if old in protected:
            renamed[old] = widget["id"] = unique_node_key(used, old)
    for row in rows:
        if row["id"] in protected:
            row["id"] = unique_node_key(used, str(row["id"]))
        if renamed:
            row["widgetIds"] = [
                renamed.get(key, key) for key in cast("list[str]", row["widgetIds"])
            ]


def synchronize_card_fields(layout: LayoutNode) -> None:
    """Merge each source's visual order without moving any existing placement."""
    full = cast("LayoutNode | None", layout.get("fullLayout"))
    if full is None:
        # Without a separately authored full layout, both views already use standard.
        return
    variants = (layout, full)
    peers = (_peer_sections(full, layout), _peer_sections(layout, full))
    if any(peers):
        _reserve_shared_ids(variants, peers)
    for target, entries in zip(variants, peers, strict=True):
        for tab, section in entries:
            _missing_section(section, tab, target)
    for source, target, capacity in (
        (layout, full, FULL_CARD_UNITS),
        (full, layout, STANDARD_CARD_UNITS),
    ):
        by_id = {section["id"]: section for section in _children(target, "tabs")}
        ids = _node_ids(target)
        for section in _children(source, "tabs"):
            peer = by_id.get(section["id"])
            if peer is None:
                continue
            if section.get("independentFields") or peer.get("independentFields"):
                section["independentFields"] = peer["independentFields"] = True
                continue
            _fill_fields(section, peer, capacity, ids)
