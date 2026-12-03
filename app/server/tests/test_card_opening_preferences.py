from pathlib import Path
from typing import cast

import pytest

from mp_crm.presentation.entity_ui import parse_ui
from mp_crm.presentation.preferences import validate_preferences
from mp_crm.records.definitions import parse_definition, read_object_resources
from mp_crm.records.errors import RecordError
from mp_crm.records.system_catalogue import SystemCatalogue


def test_card_width_preferences_are_global_and_have_layout_minima() -> None:
    value = validate_preferences(
        {
            "cardWidths": {"standard": 720, "full": 1440},
            "interfaceMode": "mobile",
        }
    )
    assert value["cardWidths"] == {"standard": 720, "full": 1440}
    assert value["interfaceMode"] == "mobile"
    for widths in ({"standard": 639, "full": 1280}, {"standard": 640, "full": 1279}):
        with pytest.raises(RecordError):
            validate_preferences({"cardWidths": widths})


def test_object_opening_keeps_create_and_view_independent() -> None:
    ui = parse_ui(
        {
            "recordOpening": {
                "kanban": {"view": "full_drawer", "create": "standard_modal"},
            },
        },
        (),
    )
    assert ui.record_opening["kanban"] == {
        "view": "full_drawer",
        "create": "standard_modal",
    }


@pytest.mark.parametrize("key", ["Task", "User", "PlanningResource", "Tag"])
def test_system_object_opening_policy_is_editable_without_replacing_its_core(
    key: str,
) -> None:
    path = Path(__file__).resolve().parents[2] / "resources/server/metadata/system"
    document = read_object_resources(path / "objects" / key)
    base = parse_definition(document)
    ui = cast("dict[str, object]", document.setdefault("ui", {}))
    ui["recordOpening"] = {
        "table": {"view": "full_drawer", "create": "standard_modal"},
        "relation": {"view": "full_modal"},
    }
    SystemCatalogue([base]).validate(parse_definition(document))
    # Opening does not authorize changes to other protected factory properties.
    ui["color"] = "#123456"
    with pytest.raises(RecordError, match="System entity properties"):
        SystemCatalogue([base]).validate(parse_definition(document))


@pytest.mark.parametrize(
    "value",
    [
        {"table": {"view": "page"}},
        {"unknown": {"view": "standard_drawer"}},
        {"calendar": {"create": "standard_modal", "delete": "full_modal"}},
    ],
)
def test_object_opening_rejects_unknown_contexts_and_modes(
    value: dict[str, object],
) -> None:
    with pytest.raises(RecordError):
        parse_ui({"recordOpening": value}, ())


def test_related_table_preferences_preserve_private_widget_settings() -> None:
    records = {
        "Parent": {
            "relatedTables": {
                "view-items:WorkItem": {
                    "columns": ["status"],
                    "columnOrder": ["status", "name"],
                    "widths": {"status": 240},
                }
            }
        },
        "WorkItem": {"columns": ["name"]},
    }
    assert validate_preferences({"records": records})["records"] == records


@pytest.mark.parametrize(
    ("scope", "settings"),
    [
        ("invalid", {"columns": ["name"]}),
        ("view-items:WorkItem", {"columns": ["name", "name"]}),
        ("view-items:WorkItem", {"widths": {"name": 20}}),
        ("view-items:WorkItem", {"unexpected": True}),
    ],
)
def test_related_table_preferences_reject_invalid_settings(
    scope: str, settings: dict[str, object]
) -> None:
    with pytest.raises(RecordError):
        validate_preferences(
            {"records": {"Parent": {"relatedTables": {scope: settings}}}}
        )
