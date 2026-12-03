"Deferred pure presentation contracts; no PostgreSQL or server startup required."

from __future__ import annotations

import json
from dataclasses import replace
from datetime import UTC, date, datetime
from pathlib import Path
from typing import TYPE_CHECKING, cast
from uuid import UUID, uuid4

import pytest

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.models import Permission
from mp_crm.presentation.calendar_values import (
    calendar_patch,
    event_payload,
    parse_range,
)
from mp_crm.presentation.entity_ui import entity_ui, parse_ui
from mp_crm.presentation.kanban_order import Placement, plan_move
from mp_crm.presentation.layouts import (
    default_layout,
    normalize_layout,
    parse_layout,
    project_layout,
)
from mp_crm.presentation.preferences import DEFAULTS, validate_preferences
from mp_crm.presentation.record_preferences import recover_record_preferences
from mp_crm.presentation.specs import CalendarSpec
from mp_crm.presentation.ui_projection import public_ui
from mp_crm.presentation.view_field_options import view_field_options
from mp_crm.records.definitions import parse_definition, read_object_resources
from mp_crm.records.errors import RecordError
from mp_crm.records.models import RecordResult
from tests.presentation_support import ENTITY, document, layout
from tests.test_calculations_metadata import relation_documents
from tests.value_assertions import nested_value, object_items, object_value
from tests.workspace_access_support import crm_policy

NINETY_MINUTES_SECONDS = 5400
ONE_HOUR_SECONDS = 60 * 60


def test_create_layout_splits_existing_wide_rows_without_losing_sidebar() -> None:
    source: dict[str, object] = {
        "formatVersion": 3,
        "kind": "create",
        "blocks": [
            {
                "key": "main",
                "rows": [
                    {
                        "key": "row",
                        "columns": [
                            {"key": key, "fields": [key]}
                            for key in ("a", "b", "c", "d")
                        ],
                    }
                ],
            }
        ],
        "sidebar": ["owner"],
    }
    result = normalize_layout(source)
    assert nested_value(result, "blocks", 0, "rows", 0, "columns", 1, "fields") == ["b"]
    assert nested_value(result, "blocks", 0, "rows", 1, "columns", 0, "fields") == ["c"]
    assert result["sidebar"] == ["owner"]
    assert normalize_layout(result) == result
    original_rows = nested_value(source, "blocks", 0, "rows")
    assert isinstance(original_rows, list)
    assert len(cast("list[object]", original_rows)) == 1


if TYPE_CHECKING:
    from mp_crm.records.models import ScalarValue


def _decision(*hidden: str) -> RecordDecision:
    definition = parse_definition(document())
    rules = (Permission(ENTITY, "read", "all"), Permission(ENTITY, "create", "all"))
    rules += tuple(Permission(ENTITY, "read", "denied", key) for key in hidden)
    return RecordDecision(definition, crm_policy(1, rules))


def _record(values: dict[str, object]) -> RecordResult:
    now = datetime(2026, 9, 15, tzinfo=UTC)
    return RecordResult(
        ENTITY, uuid4(), 1, now, now, None, cast("dict[str, ScalarValue]", values)
    )


def test_view_field_options_follow_the_draft_and_start_type() -> None:
    source = document()
    options = view_field_options(source)
    assert options["kanban"]["statusField"] == ["status"]
    assert options["calendar"]["startField"] == ["start", "end", "startDate", "endDate"]
    assert options["calendar"]["endField"] == ["end"]
    assert options["calendar"]["durationField"] == ["duration"]
    assert options["calendar"]["allDayField"] == ["allDay"]

    ui = cast("dict[str, object]", source["ui"])
    views = cast("dict[str, object]", ui["recordViews"])
    calendar = cast("dict[str, object]", views["calendar"])
    calendar["startField"] = "startDate"
    calendar["endField"] = ""
    date_options = view_field_options(source)
    assert date_options["calendar"]["endField"] == ["endDate"]
    assert date_options["calendar"]["durationField"] == []
    assert date_options["calendar"]["allDayField"] == []


def test_calendar_display_fields_follow_field_read_permissions() -> None:
    source = document()
    calendar = object_value(nested_value(source, "ui", "recordViews", "calendar"))
    calendar["cardFields"] = ["amount", "secret"]
    decision = replace(_decision("secret"), definition=parse_definition(source))
    assert nested_value(
        public_ui(decision), "recordViews", "calendar", "cardFields"
    ) == ["amount"]
    calendar["cardFields"] = ["missing"]
    with pytest.raises(RecordError):
        entity_ui(parse_definition(source))


def test_ui_defaults_and_named_option_identifiers() -> None:
    source = document()
    default_source = {key: value for key, value in source.items() if key != "ui"}
    empty = entity_ui(parse_definition(default_source))
    assert empty.kanban is None
    assert empty.calendar is None
    assert empty.navigation.visible
    assert empty.open_mode == "page"
    configured = entity_ui(parse_definition(source))
    assert configured.kanban is not None
    assert configured.calendar is not None
    assert configured.kanban.create_in == ("todo", "in_progress")
    assert configured.calendar.duration_field == "duration"
    assert configured.navigation.folder == "Work"


@pytest.mark.parametrize(
    "ui",
    [
        {"recordOpenMode": "modal"},
        {"icon": "<script>"},
        {"color": "red"},
        {"navigation": {"visible": 1}},
        {"navigation": {"order": True}},
        {"recordViews": {"table": {"enabled": False}}},
        {"recordViews": {"kanban": {"enabled": False, "statusField": "status"}}},
        {"recordViews": {"kanban": {"enabled": True, "statusField": "amount"}}},
        {
            "recordViews": {
                "kanban": {
                    "enabled": True,
                    "statusField": "status",
                    "createInOptions": ["missing"],
                }
            }
        },
        {
            "recordViews": {
                "kanban": {
                    "enabled": True,
                    "statusField": "status",
                    "createInOptions": ["todo", "todo"],
                }
            }
        },
        {
            "recordViews": {
                "kanban": {
                    "enabled": True,
                    "statusField": "status",
                    "aggregate": {"operation": "median", "field": "amount"},
                }
            }
        },
        {"recordViews": {"calendar": {"enabled": True, "startField": "startDate"}}},
        {
            "recordViews": {
                "calendar": {
                    "enabled": True,
                    "startField": "startDate",
                    "endField": "end",
                }
            }
        },
        {
            "recordViews": {
                "calendar": {
                    "enabled": True,
                    "startField": "startDate",
                    "endField": "endDate",
                    "durationField": "duration",
                }
            }
        },
        {
            "recordViews": {
                "calendar": {
                    "enabled": True,
                    "startField": "start",
                    "endField": "end",
                    "colorField": "amount",
                }
            }
        },
        {
            "recordViews": {
                "calendar": {
                    "enabled": True,
                    "startField": "start",
                    "endField": "end",
                    "defaultView": "agenda",
                }
            }
        },
    ],
)
def test_invalid_view_definitions_are_rejected(ui: dict[str, object]) -> None:
    with pytest.raises(RecordError):
        parse_definition(document() | {"ui": ui})


def test_archived_and_computed_view_drivers_are_rejected() -> None:
    definition = parse_definition(document())
    status = definition.field("status")
    for changed in (replace(status, archived=True), replace(status, storage="virtual")):
        fields = tuple(
            changed if item.key == status.key else item for item in definition.fields
        )
        with pytest.raises(RecordError):
            parse_ui(
                {"recordViews": {"kanban": {"enabled": True, "statusField": "status"}}},
                fields,
            )


def test_layout_shape_and_flat_kanban_are_distinct() -> None:
    definition = parse_definition(document())
    assert parse_layout(layout(), definition).kind == "list"
    flat = parse_layout(layout(("name", "status"), kind="kanban"), definition)
    assert flat.payload()["fields"] == ["name", "status"]
    with pytest.raises(RecordError):
        parse_layout(flat.payload() | {"blocks": list[object]()}, definition)
    with pytest.raises(RecordError):
        parse_layout(layout() | {"fields": ["name"]}, definition)


BAD_LAYOUT_CASES: list[dict[str, object]] = [
    layout(("name", "name")),
    layout(("notKnown",)),
    layout() | {"entity": "Other"},
    layout() | {"formatVersion": 1},
    layout() | {"kind": "print"},
    layout() | {"extra": True},
    layout(tuple[str, ...](), kind="kanban"),
    layout()
    | {
        "blocks": [
            {"key": "main", "rows": [{"key": "main", "columns": list[object]()}]}
        ]
    },
]


@pytest.mark.parametrize(
    "source",
    BAD_LAYOUT_CASES,
)
def test_bad_layouts_fail_closed(source: dict[str, object]) -> None:
    with pytest.raises(RecordError):
        parse_layout(source, parse_definition(document()))


def test_layout_projection_hides_fields_and_hidden_only_resource_changes() -> None:
    decision = _decision("secret", "amount")
    first = parse_layout(layout(("name", "secret")), decision.definition)
    second = parse_layout(layout(("name", "amount")), decision.definition)
    projected = project_layout(first, decision)
    assert "secret" not in json.dumps(projected)
    assert projected == project_layout(second, decision)
    assert project_layout(default_layout(decision.definition, "kanban"), decision)[
        "fields"
    ] == ["name"]


def test_create_and_detail_retain_readable_readonly_fields() -> None:
    decision = _decision()
    fields = tuple(
        replace(field, editability="read_only") if field.key == "secret" else field
        for field in decision.definition.fields
    )
    decision = replace(decision, definition=replace(decision.definition, fields=fields))
    assert "secret" in json.dumps(
        project_layout(
            parse_layout(layout(kind="create"), decision.definition), decision
        )
    )
    assert "secret" in json.dumps(
        project_layout(
            parse_layout(layout(kind="detail"), decision.definition), decision
        )
    )


def test_view_projection_does_not_reveal_hidden_driver_or_aggregate_names() -> None:
    result = public_ui(_decision("status"))
    assert nested_value(result, "recordViews", "kanban") == {"enabled": False}
    assert "colorField" not in object_value(
        nested_value(result, "recordViews", "calendar")
    )
    assert "aggregate" not in object_value(
        nested_value(public_ui(_decision("amount")), "recordViews", "kanban")
    )
    assert nested_value(public_ui(_decision("start")), "recordViews", "calendar") == {
        "enabled": False
    }


def test_date_projection_and_reverse_patch_preserve_inclusive_storage() -> None:
    definition = parse_definition(document(date_calendar=True))
    spec = entity_ui(definition).calendar
    assert spec is not None
    row = _record(
        {
            "name": "One day",
            "startDate": date(2026, 9, 15),
            "endDate": date(2026, 9, 15),
        }
    )
    event = event_payload(row, spec, definition)
    assert event is not None
    assert event["start"] == "2026-09-15"
    assert event["endExclusive"] == "2026-09-16"
    assert event["allDay"] is True
    assert calendar_patch(
        spec, definition, "2026-09-15", "2026-09-16", all_day=True
    ) == {
        "startDate": "2026-09-15",
        "endDate": "2026-09-15",
    }


def test_calendar_offsets_duration_consistency_and_uuid_title_fallback() -> None:
    definition = parse_definition(document())
    spec = entity_ui(definition).calendar
    assert spec is not None
    values = calendar_patch(
        spec,
        definition,
        "2026-09-15T12:00:00+03:00",
        "2026-09-15T10:30:00Z",
        all_day=False,
    )
    assert values["duration"] == NINETY_MINUTES_SECONDS
    assert values["start"] == "2026-09-15T09:00:00+00:00"
    row = _record(
        {
            "start": datetime(2026, 9, 15, 9, tzinfo=UTC),
            "duration": 3600,
            "status": "todo",
        }
    )
    event = event_payload(row, spec, definition)
    assert event is not None
    assert event["endExclusive"] == "2026-09-15T10:00:00Z"
    assert event["title"] == str(row.id)
    assert event["color"] == "#607d8b"


@pytest.mark.parametrize(
    ("start", "end", "expected_end"),
    [
        (
            "2026-03-29T01:30:00+01:00",
            "2026-03-29T03:30:00+02:00",
            "2026-03-29T01:30:00Z",
        ),
        (
            "2026-10-25T02:30:00+02:00",
            "2026-10-25T02:30:00+01:00",
            "2026-10-25T01:30:00Z",
        ),
    ],
)
def test_calendar_duration_uses_elapsed_time_across_dst(
    start: str, end: str, expected_end: str
) -> None:
    definition = parse_definition(document())
    spec = entity_ui(definition).calendar
    assert spec is not None
    values = calendar_patch(spec, definition, start, end, all_day=False)
    assert values["duration"] == ONE_HOUR_SECONDS
    row = _record(
        {
            "start": datetime.fromisoformat(str(values["start"])),
            "duration": values["duration"],
        }
    )
    event = event_payload(row, spec, definition)
    assert event is not None
    assert event["endExclusive"] == expected_end


@pytest.mark.parametrize(
    ("start", "end", "zone"),
    [
        ("2026-09-15", "2026-09-16", "UTC"),
        ("2026-09-15T00:00:00", "2026-09-16T00:00:00Z", "UTC"),
        ("2026-02-30T00:00:00Z", "2026-03-02T00:00:00Z", "UTC"),
        ("2026-09-15T00:00:00Z", "2026-09-15T00:00:00Z", "UTC"),
        ("2026-01-01T00:00:00Z", "2028-01-01T00:00:00Z", "UTC"),
        ("2026-09-15T00:00:00Z", "2026-09-16T00:00:00Z", "bad zone"),
    ],
)
def test_invalid_calendar_ranges_fail(start: str, end: str, zone: str) -> None:
    with pytest.raises(RecordError):
        parse_range(start, end, zone)


def test_calendar_range_keeps_client_dates_across_utc_boundaries() -> None:
    interval = parse_range(
        "2026-09-15T00:00:00+14:00", "2026-09-16T00:00:00+14:00", "Pacific/Kiritimati"
    )
    assert interval.start_date == date(2026, 9, 15)
    assert interval.start.date() == date(2026, 9, 14)


def test_calendar_rejects_fractional_duration_and_date_non_all_day() -> None:
    definition = parse_definition(document())
    spec = entity_ui(definition).calendar
    assert spec is not None
    with pytest.raises(RecordError):
        calendar_patch(
            spec,
            definition,
            "2026-09-15T00:00:00Z",
            "2026-09-15T00:00:00.5Z",
            all_day=False,
        )
    date_definition = parse_definition(document(date_calendar=True))
    with pytest.raises(RecordError):
        calendar_patch(
            CalendarSpec("startDate", "endDate"),
            date_definition,
            "2026-09-15",
            "2026-09-16",
            all_day=False,
        )


def test_move_order_supports_every_position_and_noop() -> None:
    first, second, third = (UUID(int=index) for index in (1, 2, 3))
    order = (first, second, third)
    assert plan_move(order, third, Placement("start")) == (third, first, second)
    assert plan_move(order, first, Placement("after", second)) == (second, first, third)
    assert plan_move(order, third, Placement("before", second)) == (
        first,
        third,
        second,
    )
    assert plan_move(order, third, Placement("end")) == order


@pytest.mark.parametrize(
    ("kind", "anchor"),
    [
        ("middle", None),
        ("before", None),
        ("start", UUID(int=2)),
        ("after", UUID(int=1)),
        ("before", UUID(int=9)),
    ],
)
def test_move_invalid_or_stale_anchor_fails(kind: str, anchor: UUID | None) -> None:
    with pytest.raises(RecordError):
        plan_move((UUID(int=1), UUID(int=2)), UUID(int=1), Placement(kind, anchor))


def test_preference_defaults_and_color_normalization_do_not_mutate_input() -> None:
    default_width = 300
    custom_width = 320
    raw: dict[str, object] = {"accentColor": "#AABBCC", "theme": "dark"}
    result = validate_preferences(raw)
    assert result["accentColor"] == "#aabbcc"
    assert result["theme"] == "dark"
    assert raw["accentColor"] == "#AABBCC"
    assert DEFAULTS["theme"] == "system"
    assert DEFAULTS["accentColor"] == "#2563eb"
    assert result["kanbanColumnWidth"] == default_width
    saved = validate_preferences({"kanbanColumnWidth": custom_width})
    assert saved["kanbanColumnWidth"] == custom_width


@pytest.mark.parametrize(
    "value",
    [
        {"userId": "another"},
        {"theme": "automatic"},
        {"density": "tiny"},
        {"kanbanColumnWidth": "360"},
        {"kanbanColumnWidth": 360.0},
        {"kanbanColumnWidth": 310},
        {"kanbanColumnWidth": 120},
        {"accentColor": "red"},
        {"timeZone": None},
        {"language": "<script>"},
        {"sidebarCollapsed": 1},
        {"sidebarFolders": {"folder": 1}},
        {"sidebarFolders": {"x" * 129: True}},
    ],
)
def test_bad_preferences_are_not_arbitrary_profile_fields(
    value: dict[str, object],
) -> None:
    with pytest.raises(RecordError):
        validate_preferences(value)


def test_private_notification_channels_validate_independently_of_badge() -> None:
    categories = {
        key: {"popup": True, "push": False}
        for key in ("system", "responsible", "creator", "favorites", "reminders")
    }
    categories["creator"] = {"popup": False, "push": True}
    settings = {"badge": False, "categories": categories}
    saved = validate_preferences({"notifications": settings})
    assert saved["notifications"] == settings
    with pytest.raises(RecordError):
        validate_preferences({"notifications": {"badge": False, "categories": {}}})
    with pytest.raises(RecordError):
        validate_preferences({"notifications": settings | {"badge": "false"}})


def test_sidebar_folder_preferences_accept_boolean_state() -> None:
    result = validate_preferences({"sidebarFolders": {"work": True, "archive": False}})
    assert result["sidebarFolders"] == {"work": True, "archive": False}


@pytest.mark.parametrize(
    ("kind", "limit"),
    [("detail", 4), ("compact", 2)],
)
def test_legacy_cells_upgrade_without_losing_fields(kind: str, limit: int) -> None:
    definition = parse_definition(document())
    source = layout(("name", "status", "amount", "secret"), kind=kind)
    upgraded = parse_layout(source, definition).payload()
    rows = cast("list[dict[str, object]]", nested_value(upgraded, "blocks", 0, "rows"))
    columns = [
        column
        for row in rows
        for column in cast("list[dict[str, object]]", row["columns"])
    ]
    assert all(len(cast("list[object]", row["columns"])) <= limit for row in rows)
    assert [
        key for column in columns for key in cast("list[str]", column["fields"])
    ] == ["name", "status", "amount", "secret"]
    assert all(len(cast("list[str]", column["fields"])) == 1 for column in columns)
    assert parse_layout(upgraded, definition).payload() == upgraded
    assert source["formatVersion"] == layout()["formatVersion"]


def test_modern_layout_rejects_stacked_cells_and_compact_overflow() -> None:
    definition = parse_definition(document())
    with pytest.raises(RecordError, match="at most one"):
        parse_layout(layout(kind="detail") | {"formatVersion": 3}, definition)
    full = parse_layout(layout(kind="detail"), definition).payload()
    with pytest.raises(RecordError):
        parse_layout(full | {"kind": "compact"}, definition)
    with pytest.raises(RecordError):
        parse_layout(full | {"kind": "mobile_detail"}, definition)


def test_required_sidebar_reconciles_stale_layout_after_acl_projection() -> None:
    decision = _decision("secret")
    definition = replace(
        decision.definition,
        fields=tuple(
            replace(field, required=True, editability="read_only_after_create")
            if field.key in {"secret", "amount"}
            else field
            for field in decision.definition.fields
        ),
    )
    decision = replace(decision, definition=definition)
    parsed = parse_layout(
        layout(("name",), kind="create") | {"sidebar": ["$createdAt"]}, definition
    )
    assert parsed.payload()["sidebar"] == ["$createdAt", "secret", "amount"]
    projected = project_layout(parsed, decision)
    assert projected["sidebar"] == ["$createdAt", "amount"]
    assert "secret" not in json.dumps(projected)
    explicit = parse_layout(layout(("name", "amount"), kind="create"), definition)
    assert project_layout(explicit, decision)["sidebar"] == []


def test_default_sidebar_keeps_owner_visible_and_audit_fields_in_separate_section() -> (
    None
):
    definition = replace(parse_definition(document()), owner_field="name")
    result = default_layout(definition, "detail").payload()
    assert result["sidebar"] == ["name"]
    audit = cast("list[dict[str, object]]", result["blocks"])[-1]
    assert audit["titleKey"] == "taskRecordInfo"
    assert [
        nested_value(col, "fields", 0)
        for row in object_items(audit["rows"])
        for col in object_items(row["columns"])
    ] == ["$createdAt", "$createdBy", "$updatedAt", "$updatedBy"]
    moved = layout(("name", "$createdAt"), kind="detail") | {"sidebar": ["$updatedBy"]}
    assert parse_layout(moved, definition).payload()["sidebar"] == ["$updatedBy"]


def test_default_resource_detail_keeps_scheduling_fields_in_the_fixed_group() -> None:
    path = (
        Path(__file__).resolve().parents[2]
        / "resources/server/metadata/system/objects/PlanningResource"
    )
    definition = parse_definition(read_object_resources(path))
    assert default_layout(definition, "detail").payload()["sidebar"] == [
        "section",
        "capacity",
        "showInCalendar",
        "timeZone",
        "workingHours",
    ]


@pytest.mark.parametrize("kind", ["mobile_create", "mobile_detail"])
def test_mobile_layout_is_a_list_with_missing_required_fields_appended(
    kind: str,
) -> None:
    decision = _decision("secret")
    definition = decision.definition
    parsed = parse_layout(
        {
            "formatVersion": 3,
            "entity": ENTITY,
            "kind": kind,
            "fields": ["status", "$createdAt", "secret"],
        },
        definition,
    )
    assert parsed.payload()["fields"] == ["status", "$createdAt", "secret", "name"]
    assert project_layout(parsed, decision)["fields"] == [
        "status",
        "$createdAt",
        "name",
    ]
    default = default_layout(definition, kind).payload()
    assert "blocks" not in default
    assert "sidebar" not in default
    assert cast("list[str]", default["fields"])[-4:] == [
        "$createdAt",
        "$createdBy",
        "$updatedAt",
        "$updatedBy",
    ]


def test_kanban_column_tint_is_opt_in_and_projected() -> None:
    decision = _decision()
    assert (
        nested_value(public_ui(decision), "recordViews", "kanban", "colorColumns")
        is False
    )
    source = document()
    ui = object_value(source["ui"])
    views = object_value(ui["recordViews"])
    kanban = object_value(views["kanban"])
    kanban["colorColumns"] = True
    views["kanban"] = kanban
    ui["recordViews"] = views
    source["ui"] = ui
    definition = parse_definition(source)
    assert entity_ui(definition).kanban is not None
    assert (
        nested_value(
            public_ui(replace(decision, definition=definition)),
            "recordViews",
            "kanban",
            "colorColumns",
        )
        is True
    )
    kanban["colorColumns"] = "yes"
    with pytest.raises(RecordError):
        parse_ui(ui, definition.fields)


@pytest.mark.parametrize("field", ["total", "count"])
def test_kanban_aggregate_accepts_bound_stored_numeric_rollups(field: str) -> None:
    documents = relation_documents()
    fields = cast("dict[str, object]", documents[0]["fields"])
    fields["status"] = {"type": "enum", "config": {"options": ["open"]}}
    documents[0]["ui"] = {
        "recordViews": {
            "kanban": {
                "enabled": True,
                "statusField": "status",
                "aggregate": {"operation": "avg", "field": field},
            }
        }
    }
    definitions = CalculationCatalogue([parse_definition(doc) for doc in documents])
    spec = entity_ui(definitions.objects["CalcProject"]).kanban
    assert spec is not None
    assert spec.aggregate_field == field
    assert spec.aggregate_operation == "avg"


@pytest.mark.parametrize("field", ["names", "paidTotal"])
def test_kanban_aggregate_rejects_collections_and_virtual_results(field: str) -> None:
    definitions = CalculationCatalogue(
        [parse_definition(doc) for doc in relation_documents()]
    )
    definition = definitions.objects["CalcProject"]
    status = parse_definition(document()).field("status")
    with pytest.raises(RecordError):
        parse_ui(
            {
                "recordViews": {
                    "kanban": {
                        "enabled": True,
                        "statusField": "status",
                        "aggregate": {"operation": "sum", "field": field},
                    }
                }
            },
            (*definition.fields, status),
        )


def test_damaged_stored_record_preferences_recover_without_relaxing_writes() -> None:
    raw: dict[str, object] = {
        "WorkItem": {"paneWidth": "broken", "view": "table", "unknown": True}
    }
    result, recovered = recover_record_preferences(raw)
    assert result == {"WorkItem": {"view": "table"}}
    assert recovered == ("records.WorkItem.paneWidth", "records.WorkItem.unknown")
    assert raw["WorkItem"] == {"paneWidth": "broken", "view": "table", "unknown": True}
    with pytest.raises(RecordError):
        validate_preferences({"records": raw})


def test_related_display_paths_survive_table_and_card_preferences() -> None:
    path = f"{'a' * 63}.{'b' * 63}"
    settings = {
        "columns": [path],
        "columnOrder": [path],
        "widths": {path: 240},
        "cardRelatedFields": [path],
    }
    records = {"WorkItem": settings}
    validate_preferences({"records": records})
    assert recover_record_preferences(records) == (records, ())
    with pytest.raises(RecordError):
        validate_preferences(
            {"records": {"WorkItem": {"cardRelatedFields": [path + "x"]}}}
        )
