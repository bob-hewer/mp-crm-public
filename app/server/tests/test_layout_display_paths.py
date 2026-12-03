"""Related layout fields are validated against the candidate and projected by ACL."""

from __future__ import annotations

from typing import cast

import pytest

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.models import Permission
from mp_crm.core.configuration.bundle import ConfigurationBundle
from mp_crm.presentation.display_paths import LayoutDisplayPaths
from mp_crm.presentation.layouts import parse_layout, project_layout
from mp_crm.records.errors import DefinitionError
from tests.value_assertions import nested_value
from tests.workspace_access_support import crm_policy


def candidate(
    layouts: list[dict[str, object]], *, line_entity: str = "Line"
) -> ConfigurationBundle:
    return ConfigurationBundle.parse(
        {
            "formatVersion": 1,
            "entities": [
                {
                    "formatVersion": 2,
                    "key": "Vendor",
                    "titleField": "name",
                    "fields": {
                        "name": {"type": "short_text"},
                        "city": {"type": "short_text"},
                    },
                },
                {
                    "formatVersion": 2,
                    "key": line_entity,
                    "titleField": "name",
                    "fields": {
                        "name": {"type": "short_text"},
                        "vendor": {"type": "relation"},
                    },
                    "relations": {
                        "vendor": {
                            "kind": "many_to_one",
                            "sourceField": "vendor",
                            "target": "Vendor",
                        }
                    },
                },
                {
                    "formatVersion": 2,
                    "key": "Order",
                    "titleField": "name",
                    "fields": {
                        "name": {"type": "short_text"},
                        "lines": {"type": "relation_many"},
                    },
                    "relations": {
                        "lines": {
                            "kind": "many_to_many",
                            "sourceField": "lines",
                            "target": line_entity,
                        }
                    },
                },
            ],
            "layouts": layouts,
            "navigation": None,
            "translations": {},
        }
    )


def card(entity: str, widgets: list[dict[str, object]]) -> dict[str, object]:
    return {
        "formatVersion": 4,
        "entity": entity,
        "kind": "detail",
        "left": [],
        "tabs": [{"id": "details", "widgets": widgets}],
        "startTab": "details",
    }


def widget(kind: str, field: str) -> dict[str, object]:
    return {
        "id": "example",
        "kind": kind,
        "field": field,
        "x": 0,
        "y": 0,
        "width": 6,
        "height": 1,
    }


def layout(kind: str, path: str) -> dict[str, object]:
    if kind == "detail":
        return card("Line", [widget("field", path)])
    if kind == "kanban":
        return {
            "formatVersion": 3,
            "entity": "Line",
            "kind": kind,
            "fields": ["name", path],
        }
    return {
        "formatVersion": 3,
        "entity": "Line",
        "kind": "list",
        "blocks": [
            {
                "key": "main",
                "rows": [
                    {
                        "key": "row",
                        "columns": [
                            {"key": "title", "fields": ["name"]},
                            {"key": "related", "fields": [path]},
                        ],
                    }
                ],
            }
        ],
    }


def projected(
    source: dict[str, object], denied: tuple[Permission, ...] = ()
) -> dict[str, object]:
    bundle = candidate([source])
    published = cast("list[dict[str, object]]", bundle.payload()["layouts"])[0]
    definitions = bundle.definitions
    definition = next(obj for obj in definitions if obj.key == source["entity"])
    paths = LayoutDisplayPaths(definitions)
    inaccessible = {rule.object_key for rule in denied if rule.field_key is None}
    permissions = tuple(
        Permission(obj.key, "read", "all")
        for obj in definitions
        if obj.key not in inaccessible
    )
    decision = RecordDecision(
        definition, crm_policy(1, permissions + denied), graph=paths.graph
    )
    return project_layout(parse_layout(published, definition, paths=paths), decision)


@pytest.mark.parametrize(
    ("kind", "location", "visible", "hidden"),
    [
        ("detail", ("tabs", 0, "widgets"), [widget("field", "vendor.city")], []),
        ("kanban", ("fields",), ["name", "vendor.city"], ["name"]),
        (
            "list",
            ("blocks", 0, "rows", 0, "columns"),
            [
                {"key": "title", "fields": ["name"]},
                {"key": "related", "fields": ["vendor.city"]},
            ],
            [{"key": "title", "fields": ["name"]}],
        ),
    ],
)
def test_candidate_roundtrip_and_projection(
    kind: str, location: tuple[str | int, ...], visible: object, hidden: object
) -> None:
    source = layout(kind, "vendor.city")
    assert nested_value(projected(source), *location) == visible
    for denied in (
        Permission("Line", "read", "denied", "vendor"),
        Permission("Vendor", "read", "denied", "city"),
        Permission("Vendor", "read", "denied"),
    ):
        assert nested_value(projected(source, (denied,)), *location) == hidden


@pytest.mark.parametrize(
    "path", ["vendor.noSuchField", "name.city", "vendor.city.extra"]
)
def test_candidate_rejects_non_display_paths(path: str) -> None:
    with pytest.raises(DefinitionError):
        candidate([layout("list", path)])


def test_to_many_cannot_be_a_display_path() -> None:
    with pytest.raises(DefinitionError):
        candidate([card("Order", [widget("field", "lines.name")])])


def test_mini_catalog_validates_and_projects_columns_and_widths() -> None:
    columns = {
        "columns": ["name", "vendor.city"],
        "widths": {"name": 180, "vendor.city": 240},
    }
    source = card("Line", []) | {
        "miniTableDefaults": {"standard": columns},
        "miniTablePresets": {"shared": {"name": "Shared", **columns}},
    }
    allowed = projected(source)
    hidden = projected(source, (Permission("Vendor", "read", "denied", "city"),))
    for catalog, key in (
        ("miniTableDefaults", "standard"),
        ("miniTablePresets", "shared"),
    ):
        assert nested_value(allowed, catalog, key, "columns") == ["name", "vendor.city"]
        assert nested_value(allowed, catalog, key, "widths") == columns["widths"]
        assert nested_value(hidden, catalog, key, "columns") == ["name"]
        assert nested_value(hidden, catalog, key, "widths") == {"name": 180}
    with pytest.raises(DefinitionError):
        candidate(
            [
                card("Line", [])
                | {
                    "miniTableDefaults": {
                        "standard": {"columns": [], "widths": {"vendor.missing": 80}}
                    }
                }
            ]
        )


def test_related_widget_resolves_columns_from_its_record_type() -> None:
    view: dict[str, object] = {
        "views": ["table", "kanban"],
        "columns": ["name", "vendor.city"],
        "cardFields": ["vendor.city"],
        "widths": {"vendor.city": 240},
    }

    def source(settings: dict[str, object]) -> dict[str, object]:
        return card("Order", [widget("relation", "lines") | {"view": settings}])

    location = ("tabs", 0, "widgets", 0, "view")
    assert nested_value(projected(source(view)), *location) == view
    denied = (Permission("Vendor", "read", "denied", "city"),)
    assert nested_value(projected(source(view), denied), *location) == {
        "views": ["table", "kanban"],
        "columns": ["name"],
        "cardFields": [],
        "widths": {},
    }
    with pytest.raises(DefinitionError):
        candidate([source(view | {"columns": ["lines.name"]})])


def test_task_template_validates_its_related_field_against_the_candidate() -> None:
    def source(path: str) -> dict[str, object]:
        return card("Task", []) | {
            "taskListTemplates": {"inbox": [widget("field", path)]}
        }

    candidate([source("vendor.city")], line_entity="Task")
    with pytest.raises(DefinitionError, match="related display field"):
        candidate([source("vendor.missing")], line_entity="Task")


def test_record_analytics_columns_follow_the_configured_object_and_acl() -> None:
    def source(object_key: str, columns: list[str]) -> dict[str, object]:
        item: dict[str, object] = {
            "id": "records",
            "kind": "analytics",
            "x": 0,
            "y": 0,
            "width": 6,
            "height": 3,
            "analytics": {
                "type": "records",
                "objectKey": object_key,
                "columns": columns,
            },
        }
        return card("Order", [item])

    location = ("tabs", 0, "widgets", 0, "analytics", "columns")
    saved = source("Line", ["name", "vendor.city"])
    assert nested_value(projected(saved), *location) == ["name", "vendor.city"]
    for permission in (
        Permission("Line", "read", "denied", "vendor"),
        Permission("Vendor", "read", "denied", "city"),
        Permission("Vendor", "read", "denied"),
    ):
        assert nested_value(projected(saved, (permission,)), *location) == ["name"]
    assert (
        nested_value(
            projected(saved, (Permission("Line", "read", "denied"),)), *location
        )
        == []
    )
    with pytest.raises(DefinitionError):
        candidate([source("Order", ["vendor.city"])])
    with pytest.raises(DefinitionError):
        candidate([source("Line", ["vendor.missing"])])
