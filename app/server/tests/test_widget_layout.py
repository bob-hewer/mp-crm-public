from __future__ import annotations

import json
from pathlib import Path
from typing import cast

import pytest

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.models import Permission
from mp_crm.presentation.layouts import LayoutDocument, parse_layout, project_layout
from mp_crm.presentation.parsing import unique_node_key
from mp_crm.presentation.widget_migration import migrate_record_layout
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import RecordError
from tests.presentation_support import document
from tests.test_calculations_metadata import relation_documents
from tests.value_assertions import nested_value
from tests.workspace_access_support import crm_policy

CASES = cast(
    "list[dict[str, object]]",
    json.loads(
        (
            Path(__file__).parents[2] / "client/tests/fixtures/widget-layout-cases.json"
        ).read_text(encoding="utf-8")
    ),
)
FIRST_COLUMN_SPAN = 4


@pytest.mark.parametrize("kind", ["list", "kanban"])
def test_rich_text_is_removed_from_legacy_table_and_kanban_layouts(kind: str) -> None:
    source = document()
    cast("dict[str, object]", source["fields"])["body"] = {"type": "rich_text"}
    definition = parse_definition(source)
    body = next(field for field in definition.fields if field.key == "body")
    assert not body.presentation_list
    decision = RecordDecision(
        definition, crm_policy(1, (Permission(definition.key, "read", "all"),))
    )
    layout = parse_layout(
        {
            "formatVersion": 3,
            "entity": definition.key,
            "kind": kind,
            **(
                {"fields": ["name", "body"]}
                if kind == "kanban"
                else {
                    "blocks": [
                        {
                            "key": "main",
                            "rows": [
                                {
                                    "key": "row",
                                    "columns": [
                                        {
                                            "key": "a",
                                            "width": 120,
                                            "fields": ["name", "body"],
                                        }
                                    ],
                                }
                            ],
                        }
                    ]
                }
            ),
        },
        definition,
    )
    projected = project_layout(layout, decision)
    assert (
        projected["fields"]
        if kind == "kanban"
        else nested_value(projected, "blocks", 0, "rows", 0, "columns", 0, "fields")
    ) == ["name"]


IDENTITIES = cast(
    "list[dict[str, object]]",
    json.loads(
        (
            Path(__file__).parents[2]
            / "client/tests/fixtures/widget-identity-cases.json"
        ).read_text(encoding="utf-8")
    ),
)


def analytic_layout(height: float, *, color: str = "#aB12Ef") -> dict[str, object]:
    return {
        "formatVersion": 4,
        "entity": str(document()["key"]),
        "kind": "detail",
        "left": [],
        "tabs": [
            {
                "id": "analytics-tab",
                "widgets": [
                    {
                        "id": "metric",
                        "kind": "analytics",
                        "x": 0,
                        "y": 0.5,
                        "width": 6,
                        "height": height,
                        "analytics": {
                            "type": "metric",
                            "objectKey": "Client",
                            "aggregate": "count",
                            "textColor": color,
                        },
                    }
                ],
            }
        ],
        "startTab": "analytics-tab",
    }


@pytest.mark.parametrize("height", [0.5, 1.5, 2.5, 3.5])
def test_record_analytics_half_heights_and_text_color_roundtrip(height: float) -> None:
    definition = parse_definition(document())
    raw = analytic_layout(height)
    parsed = parse_layout(raw, definition)
    assert nested_value(parsed.payload(), "tabs", 0, "widgets", 0, "height") == height
    assert (
        nested_value(
            parsed.payload(), "tabs", 0, "widgets", 0, "analytics", "textColor"
        )
        == "#aB12Ef"
    )
    assert parse_layout(parsed.payload(), definition) == parsed


@pytest.mark.parametrize("kind", ["field", "group", "actions", "relation"])
def test_non_analytic_widgets_reject_fractional_heights_above_inline(kind: str) -> None:
    definition = parse_definition(document())
    raw = analytic_layout(1.5)
    tab = cast("list[dict[str, object]]", raw["tabs"])[0]
    widget = cast("list[dict[str, object]]", tab["widgets"])[0]
    widget.pop("analytics")
    widget["kind"] = kind
    if kind == "field":
        widget["field"] = "name"
    elif kind == "group":
        widget["children"] = []
    elif kind == "relation":
        widget["field"] = "items"
        widget["view"] = {"views": ["table"]}
    with pytest.raises(RecordError, match="height"):
        parse_layout(raw, definition)


@pytest.mark.parametrize("color", ["red", "#123", "#12345g", "#12345678"])
def test_record_analytics_reject_invalid_text_color(color: str) -> None:
    with pytest.raises(RecordError, match="color"):
        parse_layout(analytic_layout(1.5, color=color), parse_definition(document()))


@pytest.mark.parametrize("case", IDENTITIES)
def test_unique_bounded_identity(case: dict[str, object]) -> None:
    assert (
        unique_node_key(set(cast("list[str]", case["used"])), str(case["hint"]))
        == case["expected"]
    )


def test_historical_left_upgrade_avoids_existing_tab_and_widget_ids() -> None:
    definition = parse_definition(document())
    raw: dict[str, object] = {
        "formatVersion": 4,
        "entity": definition.key,
        "kind": "detail",
        "left": ["name"],
        "startTab": "main-fixed",
        "tabs": [
            {
                "id": "main-fixed",
                "widgets": [
                    {
                        "id": "main-field-0",
                        "kind": "actions",
                        "x": 0,
                        "y": 0,
                        "width": 12,
                        "height": 1,
                    }
                ],
            }
        ],
    }
    result = migrate_record_layout(parse_layout(raw, definition), [], definition)
    assert nested_value(result.payload(), "main", "id") == "main-fixed-1"
    assert (
        nested_value(result.payload(), "main", "children", 0, "id") == "main-field-0-1"
    )
    assert parse_layout(result.payload(), definition) == result


def test_required_ids_are_bounded_and_appended_coordinates_are_revalidated() -> None:
    raw_definition = document()
    key = "a" + "b" * 62
    cast("dict[str, object]", raw_definition["fields"])[key] = {
        "type": "short_text",
        "required": True,
    }
    definition = parse_definition(raw_definition)
    collision = ("required-" + key)[:63]
    raw: dict[str, object] = {
        "formatVersion": 4,
        "entity": definition.key,
        "kind": "detail",
        "main": {
            "id": "main-fixed",
            "kind": "group",
            "x": 0,
            "y": 0,
            "width": 12,
            "height": 1,
            "children": [
                {
                    "id": "name",
                    "kind": "field",
                    "field": "name",
                    "x": 0,
                    "y": 0,
                    "width": 12,
                    "height": 1,
                }
            ],
        },
        "tabs": [{"id": collision, "widgets": []}],
        "startTab": collision,
    }
    result = parse_layout(raw, definition)
    assert (
        nested_value(result.payload(), "main", "children", 1, "id")
        == collision[:61] + "-1"
    )
    assert parse_layout(result.payload(), definition) == result
    main = cast("dict[str, object]", raw["main"])
    cast("list[dict[str, object]]", main["children"])[0]["y"] = 9999
    with pytest.raises(RecordError, match="widget y"):
        parse_layout(raw, definition)


@pytest.mark.parametrize("case", CASES, ids=[str(case["name"]) for case in CASES])
def test_shared_widget_contract(case: dict[str, object]) -> None:
    definition = parse_definition(document())
    raw = cast("dict[str, object]", case["layout"]) | {"entity": definition.key}
    if case["valid"]:
        result = parse_layout(raw, definition).payload()
        assert result["tabs"] == raw["tabs"]
        assert parse_layout(result, definition).payload() == result
    else:
        with pytest.raises(RecordError):
            parse_layout(raw, definition)


@pytest.mark.parametrize("label_width", [1, 32, 60, 160, 240, 400])
def test_standalone_inline_label_width_round_trips(label_width: int) -> None:
    definition = parse_definition(document())
    raw: dict[str, object] = {
        "formatVersion": 4,
        "entity": definition.key,
        "kind": "detail",
        "left": [],
        "startTab": "center",
        "tabs": [
            {
                "id": "center",
                "widgets": [
                    {
                        "id": "inline-field",
                        "kind": "field",
                        "field": "name",
                        "x": 0,
                        "y": 0,
                        "width": 12,
                        "height": 0.5,
                        "labelWidth": label_width,
                    }
                ],
            }
        ],
    }
    parsed = parse_layout(raw, definition)
    assert (
        nested_value(parsed.payload(), "tabs", 0, "widgets", 0, "labelWidth")
        == label_width
    )
    assert parse_layout(parsed.payload(), definition) == parsed


def test_migration_preserves_originals_and_acl_does_not_repack() -> None:
    definition = parse_definition(document())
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
    source: dict[str, object] = {
        "formatVersion": 3,
        "entity": decision.definition.key,
        "kind": "detail",
        "sidebar": ["$updatedBy"],
        "blocks": [
            {
                "key": "main",
                "rows": [
                    {
                        "key": "row",
                        "columns": [
                            {"key": "a", "width": 120, "fields": ["name"]},
                            {"key": "b", "width": 240, "fields": ["secret"]},
                        ],
                    }
                ],
            }
        ],
    }
    detail = LayoutDocument(decision.definition.key, "detail", json.dumps(source))
    migrated = migrate_record_layout(detail, [detail], decision.definition)
    assert migrated.payload()["legacyLayouts"] == [source]
    assert (
        nested_value(migrated.payload(), "tabs", 0, "widgets", 1, "x")
        == FIRST_COLUMN_SPAN
    )
    projected = project_layout(migrated, decision)
    assert "legacyLayouts" not in projected
    assert len(cast("list[object]", nested_value(projected, "tabs", 0, "widgets"))) == 1
    assert (
        nested_value(projected, "tabs", 0, "widgets", 0, "width") == FIRST_COLUMN_SPAN
    )
    assert migrate_record_layout(migrated, [], decision.definition) == migrated


def test_historical_snapshot_survives_field_removal_but_active_placement_does_not() -> (
    None
):
    definition = parse_definition(document())
    raw: dict[str, object] = {
        "formatVersion": 4,
        "entity": definition.key,
        "kind": "detail",
        "left": ["name"],
        "startTab": "main",
        "tabs": [{"id": "main", "widgets": []}],
        "legacyLayouts": [
            {
                "formatVersion": 3,
                "entity": definition.key,
                "kind": "mobile_detail",
                "fields": ["removedField"],
            }
        ],
    }
    assert (
        parse_layout(raw, definition).payload()["legacyLayouts"] == raw["legacyLayouts"]
    )
    with pytest.raises(RecordError):
        parse_layout(raw | {"left": ["removedField"]}, definition)


def test_fixed_main_and_additional_groups_round_trip_and_acl() -> None:
    definition = parse_definition(document())
    source: dict[str, object] = {
        "formatVersion": 4,
        "entity": definition.key,
        "kind": "detail",
        "left": ["name", "secret"],
        "startTab": "center",
        "tabs": [{"id": "center", "widgets": []}],
    }
    original = parse_layout(source, definition)
    migrated = migrate_record_layout(original, [], definition)
    assert "left" not in migrated.payload()
    assert nested_value(migrated.payload(), "main", "children", 0, "field") == "name"
    raw = migrated.payload()
    raw["leftWidgets"] = [
        {
            "id": "extra",
            "kind": "group",
            "title": "Extra",
            "x": 0,
            "y": 0,
            "width": 12,
            "height": 3,
            "children": [],
        }
    ]
    parsed = parse_layout(raw, definition)
    assert parsed.payload() == raw
    assert parse_layout(parsed.payload(), definition) == parsed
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
    public = project_layout(parsed, decision)
    assert nested_value(public, "leftWidgets", 0, "id") == "extra"
    assert [
        item["field"]
        for item in cast(
            "list[dict[str, object]]", nested_value(public, "main", "children")
        )
    ] == ["name"]
    with pytest.raises(RecordError):
        parse_layout(raw | {"left": ["name"]}, definition)
    main = cast("dict[str, object]", raw["main"])
    with pytest.raises(RecordError):
        parse_layout(raw | {"main": main | {"kind": "actions"}}, definition)


def test_acl_preserves_authored_empty_group_but_removes_denied_only_group() -> None:
    definition = parse_definition(document())
    empty: dict[str, object] = {
        "id": "empty",
        "kind": "group",
        "title": "Add fields",
        "x": 0,
        "y": 0,
        "width": 6,
        "height": 2,
        "children": [],
    }
    closed = empty | {
        "id": "closed",
        "title": "Private group",
        "x": 6,
        "children": [
            {
                "id": "closed-field",
                "kind": "field",
                "field": "secret",
                "x": 0,
                "y": 0,
                "width": 12,
                "height": 1,
            }
        ],
    }
    parsed = parse_layout(
        {
            "formatVersion": 4,
            "entity": definition.key,
            "kind": "detail",
            "left": ["name"],
            "startTab": "center",
            "tabs": [{"id": "center", "widgets": [empty, closed]}],
        },
        definition,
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
    public = project_layout(parsed, decision)
    assert nested_value(public, "tabs", 0, "widgets") == [empty]
    assert "Private group" not in json.dumps(public)


def test_placement_labels_and_alignment_roundtrip() -> None:
    definition = parse_definition(document())
    raw = analytic_layout(1)
    tab = cast("list[dict[str, object]]", raw["tabs"])[0]
    widget = cast("list[dict[str, object]]", tab["widgets"])[0]
    widget["hideTitle"] = True
    widget["title"] = "Local title"
    cast("dict[str, object]", widget["analytics"])["alignment"] = "center"
    parsed = parse_layout(raw, definition)
    assert nested_value(parsed.payload(), "tabs", 0, "widgets", 0, "hideTitle") is True
    assert parse_layout(parsed.payload(), definition) == parsed
    widget.pop("analytics")
    widget.update(kind="field", field="name", labelPosition="top")
    parsed = parse_layout(raw, definition)
    assert (
        nested_value(parsed.payload(), "tabs", 0, "widgets", 0, "labelPosition")
        == "top"
    )


def test_task_template_projects_only_the_selected_field_group() -> None:
    source = {**document(), "key": "Task"}
    definition = parse_definition(source)
    decision = RecordDecision(
        definition, crm_policy(1, (Permission("Task", "read", "all"),))
    )
    group: dict[str, object] = {
        "kind": "group",
        "id": "main-group",
        "width": 12,
        "height": 1,
        "x": 0,
        "y": 0,
        "children": [],
    }
    field = {
        "kind": "field",
        "id": "task-field",
        "field": "name",
        "width": 12,
        "height": 0.5,
        "x": 0,
        "y": 0,
    }
    raw: dict[str, object] = {
        "formatVersion": 4,
        "entity": "Task",
        "kind": "detail",
        "main": group,
        "taskListTemplates": {"crm:Client": [field], "inbox": []},
        "tabs": [{"id": "base", "widgets": []}],
        "startTab": "base",
    }
    layout = parse_layout(raw, definition)
    crm = project_layout(layout, decision, "crm:Client")
    assert nested_value(crm, "main", "children", 0, "field") == "name"
    assert (
        nested_value(project_layout(layout, decision, "inbox"), "main", "children")
        == []
    )
    assert "taskListTemplates" not in crm

    raw["taskFieldScopes"] = {"amount": "crm:Client", "secret": "all"}
    scoped = parse_layout(raw, definition)
    restricted = RecordDecision(
        definition,
        crm_policy(
            1,
            (
                Permission("Task", "read", "all"),
                Permission("Task", "read", "denied", "secret"),
            ),
        ),
    )
    assert project_layout(scoped, restricted)["taskFieldScopes"] == {
        "amount": "crm:Client"
    }
    amount = {**field, "field": "amount", "id": "amount-widget"}
    raw["taskListTemplates"] = {"crm:Client": [amount], "inbox": []}
    placed = parse_layout(raw, definition)
    assert (
        nested_value(
            project_layout(placed, restricted, "inbox"), "main", "children", 0, "field"
        )
        == "amount"
    )
    raw["taskListTemplates"] = {"crm:Client": [], "inbox": []}
    hidden = parse_layout(raw, definition)
    for template in ("crm:Client", "inbox", None):
        projected = project_layout(hidden, restricted, template)
        assert all(
            item["field"] != "amount"
            for item in cast(
                "list[dict[str, object]]", nested_value(projected, "main", "children")
            )
        )
    raw["taskFieldScopes"] = {"name": "inbox"}
    with pytest.raises(RecordError, match="Required task fields"):
        parse_layout(raw, definition)
    raw["taskFieldScopes"] = {"amount": "board:invalid"}
    with pytest.raises(RecordError, match="Invalid task field scope"):
        parse_layout(raw, definition)


def test_expanded_multi_relation_field_keeps_separate_view_fields() -> None:
    definition = parse_definition(relation_documents()[0])
    raw = analytic_layout(1)
    raw["entity"] = definition.key
    widget = cast("dict[str, object]", nested_value(raw, "tabs", 0, "widgets", 0))
    widget.pop("analytics")
    widget.update(
        kind="field",
        field="items",
        view={
            "views": ["table", "kanban", "calendar"],
            "columns": ["name"],
            "cardFields": ["amount"],
            "calendarFields": ["status"],
        },
    )
    assert (
        nested_value(
            parse_layout(raw, definition).payload(), "tabs", 0, "widgets", 0, "view"
        )
        == widget["view"]
    )
    widget["field"] = "name"
    with pytest.raises(RecordError, match="multi-relation"):
        parse_layout(raw, definition)
