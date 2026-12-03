from __future__ import annotations

from copy import deepcopy
from typing import cast

import pytest

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.models import Permission
from mp_crm.presentation.card_layouts import CARD_LAYOUT_FORMAT_VERSION
from mp_crm.presentation.layouts import parse_layout, project_layout
from mp_crm.presentation.mini_tables import (
    validate_mini_table_references,
    validate_mini_table_widget,
)
from mp_crm.presentation.widget_migration import migrate_record_layout
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import RecordError
from tests.presentation_support import document
from tests.workspace_access_support import crm_policy


def old_layout() -> dict[str, object]:
    return {
        "formatVersion": 4,
        "entity": str(document()["key"]),
        "kind": "detail",
        "left": [],
        "startTab": "details",
        "tabs": [
            {
                "id": "details",
                "title": "Details",
                "widgets": [
                    {
                        "id": "name",
                        "kind": "field",
                        "field": "name",
                        "x": 0,
                        "y": 0,
                        "width": 6,
                        "height": 1,
                    },
                    {
                        "id": "secret",
                        "kind": "field",
                        "field": "secret",
                        "x": 6,
                        "y": 0,
                        "width": 6,
                        "height": 1,
                    },
                ],
            }
        ],
    }


def test_upgrade_preserves_sections_and_independent_variants() -> None:
    definition = parse_definition(document())
    original = parse_layout(old_layout(), definition)
    upgraded = migrate_record_layout(original, [], definition)
    payload = upgraded.payload()
    assert payload["formatVersion"] == CARD_LAYOUT_FORMAT_VERSION
    assert payload["cardTabs"] == [
        {
            "id": "main-tab",
            "titleKey": "main",
            "sectionIds": ["details"],
            "services": [
                "tasks",
                "subtasks",
                "dependencies",
                "bookingAccess",
                "resourceLoad",
                "resources",
                "files",
                "history",
            ],
        }
    ]
    full = cast("dict[str, object]", payload["fullLayout"])
    assert full["tabs"] == payload["tabs"]
    assert full["tabs"] is not payload["tabs"]
    assert migrate_record_layout(upgraded, [], definition) == upgraded


@pytest.mark.parametrize("full", [False, True])
def test_section_default_requires_a_boolean_in_each_variant(*, full: bool) -> None:
    definition = parse_definition(document())
    layout = migrate_record_layout(
        parse_layout(old_layout(), definition), [], definition
    ).payload()
    variant = cast("dict[str, object]", layout["fullLayout"]) if full else layout
    selected = cast("list[dict[str, object]]", variant["tabs"])[0]
    selected["expandedOnOpen"] = True
    assert parse_layout(layout, definition).payload() == layout
    selected["expandedOnOpen"] = "true"
    with pytest.raises(RecordError, match="expandedOnOpen"):
        parse_layout(layout, definition)


def test_repeat_field_in_separate_sections_only() -> None:
    definition = parse_definition(document())
    source = migrate_record_layout(
        parse_layout(old_layout(), definition), [], definition
    ).payload()
    sections = cast("list[dict[str, object]]", source["tabs"])
    first_widget = cast("list[dict[str, object]]", sections[0]["widgets"])[0]
    copy_widget = {**first_widget, "id": "copy"}
    repeat: dict[str, object] = {
        "id": "other",
        "widgets": [copy_widget],
        "rows": [{"id": "other-row", "widgetIds": ["copy"]}],
    }
    sections.append(repeat)
    card_tab = cast("list[dict[str, object]]", source["cardTabs"])[0]
    cast("list[str]", card_tab["sectionIds"]).append("other")
    merged = parse_layout(source, definition).payload()
    peer = cast("dict[str, object]", merged["fullLayout"])
    assert cast("list[dict[str,object]]", peer["tabs"])[-1]["id"] == "other"
    assert parse_layout(merged, definition).payload() == merged
    repeat["widgets"] = [copy_widget, {**copy_widget, "id": "copy2"}]
    repeat["rows"] = [{"id": "other-row", "widgetIds": ["copy", "copy2"]}]
    with pytest.raises(RecordError, match="unique"):
        parse_layout(source, definition)


@pytest.mark.parametrize(("units", "valid"), [(2, False), (3, True), (4, True)])
def test_field_group_minimum_is_480_pixels(units: int, *, valid: bool) -> None:
    definition = parse_definition(document())
    source = migrate_record_layout(
        parse_layout(old_layout(), definition), [], definition
    ).payload()
    section = cast("list[dict[str, object]]", source["tabs"])[0]
    section["widgets"] = [
        {
            "id": "group",
            "kind": "group",
            "x": 0,
            "y": 0,
            "width": 12,
            "height": 1,
            "widthUnits": units,
            "children": section["widgets"],
        }
    ]
    section["rows"] = [{"id": "group-row", "widgetIds": ["group"]}]
    if not valid:
        with pytest.raises(RecordError):
            parse_layout(source, definition)
    else:
        assert parse_layout(source, definition).payload() == source


def test_relation_tags_display_is_independent_from_rectangular_collection_style() -> (
    None
):
    validate_mini_table_widget({"kind": "relation", "miniTable": {"display": "tags"}})
    validate_mini_table_widget(
        {
            "kind": "relation",
            "collectionStyle": "chips",
            "miniTable": {"display": "tags"},
        }
    )


def test_list_template_preserves_the_full_supported_drag_width() -> None:
    source: dict[str, object] = {
        "formatVersion": 3,
        "entity": str(document()["key"]),
        "kind": "list",
        "blocks": [
            {
                "key": "main",
                "rows": [
                    {
                        "key": "row",
                        "columns": [
                            {"key": "name", "fields": ["name"], "width": 1480},
                        ],
                    }
                ],
            }
        ],
    }
    assert parse_layout(source, parse_definition(document())).payload() == source


def test_acl_projection_removes_hidden_fields_and_row_references() -> None:
    definition = parse_definition(document())
    upgraded = migrate_record_layout(
        parse_layout(old_layout(), definition), [], definition
    )
    decision = RecordDecision(
        definition,
        crm_policy(
            1,
            (
                Permission(definition.key, "read", "all"),
                Permission(definition.key, "read", "denied", "secret"),
            ),
        ),
    )
    projected = project_layout(upgraded, decision)
    assert "fullLayout" in projected
    for variant in (projected, cast("dict[str, object]", projected["fullLayout"])):
        section = cast("list[dict[str, object]]", variant["tabs"])[0]
        assert [
            item["field"]
            for item in cast("list[dict[str, object]]", section["widgets"])
        ] == ["name"]
        assert cast("list[dict[str, object]]", section["rows"])[0]["widgetIds"] == [
            "name"
        ]


def test_invalid_full_variant_and_dangling_rows_are_not_accepted() -> None:
    definition = parse_definition(document())
    upgraded = migrate_record_layout(
        parse_layout(old_layout(), definition), [], definition
    ).payload()
    assert "fullLayout" in upgraded
    invalid = deepcopy(upgraded)
    full = cast("dict[str, object]", invalid["fullLayout"])
    section = cast("list[dict[str, object]]", full["tabs"])[0]
    cast("list[dict[str, object]]", section["widgets"])[0]["field"] = "doesNotExist"
    with pytest.raises(RecordError):
        parse_layout(invalid, definition)
    invalid = deepcopy(upgraded)
    section = cast("list[dict[str, object]]", invalid["tabs"])[0]
    cast("list[dict[str, object]]", section["rows"])[0]["widgetIds"] = ["unknown"]
    with pytest.raises(RecordError):
        parse_layout(invalid, definition)


def test_mini_table_presets_follow_field_permissions() -> None:
    definition = parse_definition(document())
    source = old_layout()
    source["miniTableDefaults"] = {
        "standard": {
            "columns": ["name", "secret"],
            "widths": {"name": 160, "secret": 320},
        },
        "full": {"columns": ["name", "amount"]},
    }
    source["miniTablePresets"] = {
        "services": {
            "name": "Services",
            "columns": ["secret", "name"],
            "widths": {"secret": 160},
        },
    }
    decision = RecordDecision(
        definition,
        crm_policy(
            1,
            (
                Permission(definition.key, "read", "all"),
                Permission(definition.key, "read", "denied", "secret"),
            ),
        ),
    )
    projected = project_layout(parse_layout(source, definition), decision)
    defaults = cast("dict[str, dict[str, object]]", projected["miniTableDefaults"])
    assert defaults["standard"] == {"columns": ["name"], "widths": {"name": 160}}
    presets = cast("dict[str, dict[str, object]]", projected["miniTablePresets"])
    assert presets["services"] == {
        "name": "Services",
        "columns": ["name"],
        "widths": {},
    }


def test_shared_presets_validate_real_relation_targets_and_block_removal() -> None:
    target = parse_definition(
        {
            "formatVersion": 2,
            "key": "ServiceItem",
            "titleField": "name",
            "fields": {"name": {"type": "short_text"}},
        }
    )
    owner = parse_definition(
        {
            "formatVersion": 2,
            "key": "Order",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text"},
                "services": {"type": "relation_many"},
            },
            "relations": {
                "services": {
                    "kind": "many_to_many",
                    "sourceField": "services",
                    "target": "ServiceItem",
                }
            },
        }
    )
    target_source: dict[str, object] = {
        "formatVersion": 4,
        "entity": target.key,
        "kind": "detail",
        "left": [],
        "tabs": [{"id": "details", "widgets": []}],
        "startTab": "details",
        "miniTablePresets": {
            "shared": {"name": "Services", "columns": ["name"], "widths": {"name": 320}}
        },
    }
    owner_source: dict[str, object] = {
        "formatVersion": 4,
        "entity": owner.key,
        "kind": "detail",
        "left": [],
        "tabs": [
            {
                "id": "details",
                "widgets": [
                    {
                        "id": "services",
                        "kind": "relation",
                        "field": "services",
                        "x": 0,
                        "y": 0,
                        "width": 12,
                        "height": 4,
                        "view": {"views": ["table"]},
                        "miniTable": {"presets": {target.key: "shared"}},
                    }
                ],
            }
        ],
        "startTab": "details",
    }
    referenced = migrate_record_layout(parse_layout(owner_source, owner), [], owner)
    preset_owner = parse_layout(target_source, target)
    validate_mini_table_references([referenced, preset_owner], [owner, target])
    del target_source["miniTablePresets"]
    with pytest.raises(RecordError, match="unavailable preset"):
        validate_mini_table_references(
            [referenced, parse_layout(target_source, target)], [owner, target]
        )
    foreign = deepcopy(referenced.payload())
    full = cast("dict[str, object]", foreign["fullLayout"])
    section = cast("list[dict[str, object]]", full["tabs"])[0]
    widget = cast("list[dict[str, object]]", section["widgets"])[0]
    widget["miniTable"] = {"presets": {owner.key: "shared"}}
    with pytest.raises(RecordError, match="unavailable preset"):
        validate_mini_table_references(
            [parse_layout(foreign, owner), preset_owner], [owner, target]
        )


def test_upgrade_keeps_fifty_sections_and_separate_left_widgets() -> None:
    definition = parse_definition(document())
    source = old_layout()
    del source["left"]
    source["main"] = {
        "id": "main",
        "kind": "group",
        "x": 0,
        "y": 0,
        "width": 12,
        "height": 1,
        "children": [],
    }
    sections = cast("list[dict[str, object]]", source["tabs"])
    source["leftWidgets"] = sections[0]["widgets"]
    section_count = 50
    source["tabs"] = [
        {"id": f"section-{index}", "widgets": []} for index in range(section_count)
    ]
    source["startTab"] = "section-0"
    upgraded = migrate_record_layout(parse_layout(source, definition), [], definition)
    payload = upgraded.payload()
    for variant in (payload, cast("dict[str, object]", payload["fullLayout"])):
        tabs = cast("list[dict[str, object]]", variant["tabs"])
        assert len(tabs) == section_count + 1
        assert tabs[0]["widgets"]
    assert parse_layout(payload, definition) == upgraded


@pytest.mark.parametrize("long_ids", [False, True])
def test_upgrade_keeps_valid_near_limit_layouts_with_row_metadata(
    *,
    long_ids: bool,
) -> None:
    definition = parse_definition(document())
    count = 950 if long_ids else 420
    size = 475 if long_ids else 420
    widgets: list[dict[str, object]] = [
        {
            "id": f"w{index:04d}" + ("a" * 58 if long_ids else ""),
            "kind": "actions",
            "x": 0,
            "y": index % size,
            "width": 12,
            "height": 1,
            **({} if long_ids else {"title": "a" * 200}),
        }
        for index in range(count)
    ]
    source: dict[str, object] = {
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
            "children": [],
        },
        "tabs": [
            {"id": f"section-{index}", "widgets": widgets[offset : offset + size]}
            for index, offset in enumerate(range(0, count, size))
        ],
        "startTab": "section-0",
    }
    if long_ids:
        tabs = cast("list[dict[str, object]]", source["tabs"])
        for index, section in enumerate(tabs):
            section["id"] = "s" + "a" * 61 + str(index)
        source["startTab"] = tabs[0]["id"]
    original = parse_layout(source, definition)
    upgraded = migrate_record_layout(original, [], definition)
    assert parse_layout(upgraded.payload(), definition) == upgraded


def _short_node_key(index: int) -> str:
    key = ""
    while index >= 0:
        index, digit = divmod(index, 26)
        key = chr(97 + digit) + key
        index -= 1
    return key


def test_upgrade_keeps_valid_layout_at_the_legacy_node_limit() -> None:
    definition = parse_definition(
        {
            "formatVersion": 2,
            "key": "ManyActions",
            "titleField": "name",
            "fields": {"name": {"type": "short_text"}},
        }
    )
    widgets: list[dict[str, object]] = [
        {
            "id": _short_node_key(index),
            "kind": "actions",
            "x": index % 12,
            "y": (index % 500) // 12,
            "width": 1,
            "height": 1,
        }
        for index in range(1994)
    ]
    source: dict[str, object] = {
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
            "children": [],
        },
        "leftWidgets": [
            {
                "id": "left-action",
                "kind": "actions",
                "x": 0,
                "y": 0,
                "width": 1,
                "height": 1,
            }
        ],
        "tabs": [
            {"id": f"section-{index}", "widgets": widgets[offset : offset + 500]}
            for index, offset in enumerate(range(0, len(widgets), 500))
        ],
        "startTab": "section-0",
    }
    original = parse_layout(source, definition)
    upgraded = migrate_record_layout(original, [], definition)
    assert parse_layout(upgraded.payload(), definition) == upgraded


def test_upgrade_keeps_the_supported_historical_left_field_list_at_node_limit() -> None:
    keys = [f"f{index}" for index in range(500)]
    definition = parse_definition(
        {
            "formatVersion": 2,
            "key": "WideObject",
            "titleField": keys[0],
            "fields": {key: {"type": "short_text"} for key in keys},
        }
    )
    widgets: list[dict[str, object]] = [
        {
            "id": _short_node_key(index),
            "kind": "actions",
            "x": index % 12,
            "y": (index % 500) // 12,
            "width": 1,
            "height": 1,
        }
        for index in range(1996)
    ]
    source: dict[str, object] = {
        "formatVersion": 4,
        "entity": definition.key,
        "kind": "detail",
        "left": keys,
        "tabs": [
            {"id": f"section-{index}", "widgets": widgets[offset : offset + 500]}
            for index, offset in enumerate(range(0, len(widgets), 500))
        ],
        "startTab": "section-0",
    }
    original = parse_layout(source, definition)
    upgraded = migrate_record_layout(original, [], definition)
    payload = upgraded.payload()
    main = cast("dict[str, object]", payload["main"])
    assert len(cast("list[object]", main["children"])) == len(keys)
    assert parse_layout(payload, definition) == upgraded


def test_upgrade_keeps_long_section_rows_and_historical_fields_within_v5_budget() -> (
    None
):
    keys = [f"f{index}" for index in range(500)]
    definition = parse_definition(
        {
            "formatVersion": 2,
            "key": "LongRows",
            "titleField": keys[0],
            "fields": {key: {"type": "short_text"} for key in keys},
        }
    )
    widgets: list[dict[str, object]] = [
        {
            "id": "".join(chr(97 + index // divisor % 26) for divisor in (676, 26, 1)),
            "kind": "actions",
            "x": 0,
            "y": index % 475,
            "width": 1,
            "height": 1,
        }
        for index in range(1900)
    ]
    sections = [
        {"id": "s" + "a" * 61 + str(index), "widgets": widgets[offset : offset + 475]}
        for index, offset in enumerate(range(0, len(widgets), 475))
    ]
    source: dict[str, object] = {
        "formatVersion": 4,
        "entity": definition.key,
        "kind": "detail",
        "left": keys,
        "tabs": sections,
        "startTab": sections[0]["id"],
    }
    original = parse_layout(source, definition)
    upgraded = migrate_record_layout(original, [], definition)
    assert parse_layout(upgraded.payload(), definition) == upgraded
