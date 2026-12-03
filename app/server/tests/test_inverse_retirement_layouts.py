"""Retiring generated inverse metadata must never strand saved layout widgets."""

from mp_crm.records.schema import (
    _layout_references_retired_field,  # pyright: ignore[reportPrivateUsage]
)


def test_retired_inverse_layout_dependency_is_detected_recursively() -> None:
    layout: dict[str, object] = {
        "entity": "Order",
        "main": {
            "children": [
                {"kind": "relation", "field": "tasks", "view": {}},
                {"kind": "field", "field": "name"},
            ]
        },
    }
    assert _layout_references_retired_field(layout, {"tasks"})
    assert not _layout_references_retired_field(layout, {"contacts"})
    assert _layout_references_retired_field(
        {"legacyLayouts": [{"sidebar": ["name", "tasks"]}]},
        {"tasks"},
    )


def test_retired_inverse_layout_dependency_ignores_unrelated_text() -> None:
    assert not _layout_references_retired_field(
        {"title": "tasks", "field": "name", "labels": ["tasks"]},
        {"tasks"},
    )


def test_retirement_detects_additional_layout_field_references() -> None:
    for layout in (
        {"left": ["name", "tasks"]},
        {"miniTableDefaults": {"standard": {"columns": ["tasks"]}}},
        {"miniTablePresets": {"preset": {"widths": {"tasks": 200}}}},
        {"taskFieldScopes": {"tasks": "all"}},
    ):
        assert _layout_references_retired_field(layout, {"tasks"})


def test_retirement_checks_related_views_in_target_scope() -> None:
    layout = {
        "kind": "relation",
        "field": "contacts",
        "view": {"columns": ["tasks"]},
    }
    assert not _layout_references_retired_field(layout, {"tasks"})
    assert _layout_references_retired_field(layout, set(), {"contacts": {"tasks"}})
