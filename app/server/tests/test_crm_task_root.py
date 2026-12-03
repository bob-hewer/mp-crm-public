"""CRM root metadata enriches publication drafts without overwriting existing fields."""

from typing import cast

import pytest

from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.presentation.entity_ui import entity_ui
from mp_crm.records.crm_task_root import (
    schedule_candidate,
    with_calendar_deadline,
    with_root_schedule,
)
from mp_crm.records.definitions import parse_definition


@pytest.mark.parametrize("existing_schedule", [False, True])
def test_date_calendar_remains_valid_when_tasks_require_a_root(
    *,
    existing_schedule: bool,
) -> None:
    raw: dict[str, object] = {
        "formatVersion": 2,
        "key": "Project",
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text"},
            "starts": {"type": "date"},
            "ends": {"type": "date"},
        },
        "ui": {
            "tasksEnabled": True,
            "recordViews": {
                "calendar": {
                    "enabled": True,
                    "startField": "starts",
                    "endField": "ends",
                    "defaultView": "month",
                }
            },
        },
    }
    if existing_schedule:
        raw = with_calendar_deadline(raw)
    output = with_root_schedule(raw)
    definition = parse_definition(output)
    ui = entity_ui(definition)
    assert ui.calendar is not None
    assert ui.schedule is not None
    assert ui.calendar.start_field == ui.schedule.start_field == "starts"
    assert ui.calendar.end_field == ui.schedule.end_field == "ends"
    assert ui.calendar.default_view == "month"
    assert ui.calendar.duration_field is ui.calendar.all_day_field is None
    assert ui.schedule.duration_field is ui.schedule.all_day_field is None
    assert ui.task_deadline_field == "scheduleDeadline"
    fields = cast("dict[str, dict[str, object]]", output["fields"])
    assert fields == {
        "name": {"type": "short_text"},
        "starts": {"type": "date"},
        "ends": {"type": "date"},
        "scheduleDeadline": {"type": "datetime"},
    }
    assert with_root_schedule(output) == output


def test_managed_schedule_uses_existing_full_calendar_and_unique_deadline() -> None:
    raw: dict[str, object] = {
        "key": "Project",
        "fields": {
            "starts": {"type": "datetime"},
            "ends": {"type": "datetime"},
            "scheduleDeadline": {"type": "short_text"},
        },
        "ui": {
            "tasksEnabled": True,
            "recordViews": {
                "calendar": {
                    "enabled": True,
                    "startField": "starts",
                    "endField": "ends",
                }
            },
        },
    }
    output = with_root_schedule(raw)
    ui = cast("dict[str,object]", output["ui"])
    schedule = cast("dict[str,object]", ui["schedule"])
    mapping = cast("dict[str,str]", schedule["mapping"])
    fields = cast("dict[str,dict[str,object]]", output["fields"])
    assert mapping["startField"] == "starts"
    assert mapping["endField"] == "ends"
    calendar = cast("dict[str, dict[str, object]]", ui["recordViews"])["calendar"]
    assert calendar["durationField"] == mapping["durationField"]
    assert ui["taskDeadlineField"] == "scheduleDeadline2"
    assert fields["scheduleDeadline2"]["type"] == "datetime"
    assert with_root_schedule(output) == output


def test_calendar_without_tasks_gets_a_deadline_for_its_existing_schedule() -> None:
    source = {
        "key": "Project",
        "fields": {"starts": {"type": "datetime"}},
        "ui": {"recordViews": {"calendar": {"enabled": True, "startField": "starts"}}},
    }
    document = {"entities": [source]}
    output = schedule_candidate(document)
    assert is_string_object(output)
    published = cast("list[dict[str, object]]", output["entities"])[0]
    ui = cast("dict[str, object]", published["ui"])
    fields = cast("dict[str, object]", published["fields"])
    assert ui["taskDeadlineField"] == "scheduleDeadline"
    assert fields["scheduleDeadline"] == {"type": "datetime"}
    assert "tasksEnabled" not in ui
    assert schedule_candidate(output) is output

    rooted = with_root_schedule({**published, "ui": {**ui, "tasksEnabled": True}})
    rooted_ui = cast("dict[str, object]", rooted["ui"])
    rooted_fields = cast("dict[str, object]", rooted["fields"])
    assert rooted_ui["taskDeadlineField"] == "scheduleDeadline"
    assert "scheduleDeadline2" not in rooted_fields


def test_only_an_active_pipeline_requires_the_calendar_for_tasks() -> None:
    entity = {
        "key": "Project",
        "fields": {},
        "ui": {"tasksEnabled": True, "recordViews": {"calendar": {"enabled": False}}},
    }
    configuration = {"pipelines": [{"active": False}]}
    owner = {
        "objectKey": "Project",
        "configuration": configuration,
    }
    document = {"entities": [entity], "pipelines": [owner]}
    assert schedule_candidate(document) is document

    configuration["pipelines"][0]["active"] = True
    published = cast("dict[str, list[dict[str, object]]]", schedule_candidate(document))
    ui = cast("dict[str, object]", published["entities"][0]["ui"])
    calendar = cast("dict[str, dict[str, object]]", ui["recordViews"])["calendar"]
    assert calendar["enabled"] is True
    assert calendar["startField"] == "scheduleStart"
    assert ui["globalCalendar"] is False
    assert schedule_candidate(published) is published
