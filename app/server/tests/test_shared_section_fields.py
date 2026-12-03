from __future__ import annotations

from typing import TYPE_CHECKING, cast

from mp_crm.presentation.layouts import parse_layout
from mp_crm.presentation.widget_migration import migrate_record_layout
from mp_crm.records.definitions import parse_definition
from tests.presentation_support import document
from tests.test_card_layout_variants import old_layout

if TYPE_CHECKING:
    from mp_crm.presentation.shared_section_fields import LayoutNode as Node

LEGACY_SECTIONS = 51
LEGACY_TABS = 50
LEGACY_PLACEMENTS = 500


def field(key: str, units: int = 2, *, identifier: str | None = None) -> Node:
    return {
        "id": identifier or key,
        "kind": "field",
        "field": key,
        "x": 0,
        "y": 0,
        "width": 6,
        "height": 1,
        "widthUnits": units,
    }


def section(
    key: str, widgets: list[Node], rows: list[list[str]], *, independent: bool = False
) -> Node:
    return {
        "id": key,
        "title": key.capitalize(),
        "expandedOnOpen": True,
        **({"independentFields": True} if independent else {}),
        "widgets": widgets,
        "rows": [{"id": f"{key}-{i}", "widgetIds": row} for i, row in enumerate(rows)],
    }


def variant(sections: list[Node], tab: str = "first") -> Node:
    return {
        "main": {
            "id": "main",
            "kind": "group",
            "x": 0,
            "y": 0,
            "width": 12,
            "height": 1,
            "children": [],
        },
        "tabs": sections,
        "startTab": sections[0]["id"],
        "startCardTab": tab,
        "cardTabs": [
            {
                "id": tab,
                "title": tab.capitalize(),
                "sectionIds": [s["id"] for s in sections],
                "services": [],
            }
        ],
    }


def layout(standard: Node, full: Node) -> Node:
    return {
        "formatVersion": 5,
        "kind": "detail",
        "entity": document()["key"],
        **standard,
        "fullLayout": full,
    }


def sections(v: Node) -> list[Node]:
    return cast("list[Node]", v["tabs"])


def test_composition_fills_free_rows_in_visual_order_and_preserves_placement() -> None:
    standard = section("details", [field("name", 3)], [["name"], []])
    full = section(
        "details",
        [field("name", 1), field("secret", 4), field("status", 3)],
        [["name", "status", "secret"]],
    )
    original = layout(variant([standard]), variant([full]))
    definition = parse_definition(document())
    result = parse_layout(original, definition).payload()
    placed = sections(result)[0]
    assert placed["rows"] == [
        {"id": "details-0", "widgetIds": ["name"]},
        {"id": "details-1", "widgetIds": ["status", "secret"]},
    ]
    assert cast("list[Node]", placed["widgets"])[0] == field("name", 3)
    assert cast("list[Node]", placed["widgets"])[1:] == [
        field("status"),
        field("secret"),
    ]
    assert sections(cast("Node", result["fullLayout"])) == [full]
    assert parse_layout(result, definition).payload() == result
    assert sections(original)[0] == standard


def test_transfer_missing_sections_tabs_and_disjoint_id_collisions() -> None:
    source = section("extra", [field("name")], [["name"]])
    base = section("details", [field("status", identifier="extra")], [["extra"]])
    cast("list[Node]", base["rows"])[0]["id"] = "source-tab"
    secret = section("private", [field("secret")], [["secret"]], independent=True)
    original = layout(variant([source, secret], "source-tab"), variant([base], "extra"))
    definition = parse_definition(document())
    result = parse_layout(original, definition).payload()
    full = cast("Node", result["fullLayout"])
    assert [s["id"] for s in sections(full)] == ["details", "extra"]
    peer_base = sections(full)[0]
    local = cast("list[Node]", peer_base["widgets"])[0]
    assert local["field"] == "status"
    assert local["id"] != "extra"
    row = cast("list[Node]", peer_base["rows"])[0]
    assert row["widgetIds"] == [local["id"]]
    assert row["id"] != "source-tab"
    source_tab = next(
        tab for tab in cast("list[Node]", full["cardTabs"]) if tab["id"] == "source-tab"
    )
    assert source_tab["title"] == "Source-tab"
    assert source_tab["sectionIds"] == ["extra"]
    assert full["startCardTab"] != "extra"
    assert cast("list[Node]", result["cardTabs"])[-1]["id"] == full["startCardTab"]
    assert parse_layout(result, definition).payload() == result


def test_independent_flag_and_fields_inside_groups_are_respected() -> None:
    nested = field("name")
    group: Node = {
        "id": "group",
        "kind": "group",
        "x": 0,
        "y": 0,
        "width": 12,
        "height": 1,
        "widthUnits": 4,
        "children": [nested],
    }
    std = [
        section("details", [group], [["group"]]),
        section("private", [field("secret")], [["secret"]], independent=True),
    ]
    full = [
        section("details", [field("name")], [["name"]]),
        section("private", [field("status")], [["status"]]),
    ]
    result = parse_layout(
        layout(variant(std), variant(full)), parse_definition(document())
    ).payload()
    assert sections(result)[0] == std[0]
    assert sections(cast("Node", result["fullLayout"])) == [
        full[0],
        {**full[1], "independentFields": True},
    ]


def test_unpaired_v5_uses_single_layout_without_inventing_second_variant() -> None:
    definition = parse_definition(document())
    single = migrate_record_layout(
        parse_layout(old_layout(), definition), [], definition
    ).payload()
    single.pop("fullLayout")
    read = migrate_record_layout(
        parse_layout(single, definition), [], definition
    ).payload()
    assert read == single


def test_all_legacy_sections_and_tabs_fit_after_union() -> None:
    def many(prefix: str) -> Node:
        items = [
            section(
                f"{prefix}-{i}",
                [field("name", identifier=f"{prefix}-field-{i}")],
                [[f"{prefix}-field-{i}"]],
            )
            for i in range(LEGACY_SECTIONS)
        ]
        result = variant(items)
        tabs = [
            {"id": f"{prefix}-tab-{i}", "sectionIds": [items[i]["id"]], "services": []}
            for i in range(LEGACY_TABS)
        ]
        cast("list[str]", tabs[-1]["sectionIds"]).append(str(items[-1]["id"]))
        return {**result, "cardTabs": tabs, "startCardTab": tabs[0]["id"]}

    result = parse_layout(
        layout(many("standard"), many("full")), parse_definition(document())
    ).payload()
    for part in (result, cast("Node", result["fullLayout"])):
        assert len(sections(part)) == 2 * LEGACY_SECTIONS
        assert len(cast("list[Node]", part["cardTabs"])) == 2 * LEGACY_TABS


def test_union_of_two_full_legacy_sections_fits_without_changing_existing_rows() -> (
    None
):
    def many(prefix: str) -> Node:
        fields = [field(f"{prefix}{i}", 4) for i in range(LEGACY_PLACEMENTS)]
        return variant(
            [section("details", fields, [[str(item["id"])] for item in fields])]
        )

    metadata = document()
    fields = cast("Node", metadata["fields"])
    for prefix in ("standard", "full"):
        fields.update(
            {f"{prefix}{i}": {"type": "short_text"} for i in range(LEGACY_PLACEMENTS)}
        )
    result = parse_layout(
        layout(many("standard"), many("full")), parse_definition(metadata)
    ).payload()
    standard = sections(result)[0]
    assert len(cast("list[Node]", standard["widgets"])) == 2 * LEGACY_PLACEMENTS
    rows = cast("list[Node]", standard["rows"])
    assert len(rows) == LEGACY_PLACEMENTS + LEGACY_PLACEMENTS // 2
    assert rows[-1]["widgetIds"] == ["full498", "full499"]
    assert rows[LEGACY_PLACEMENTS - 1]["widgetIds"] == ["standard499"]
