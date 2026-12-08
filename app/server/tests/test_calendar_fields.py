"""Calendar inverses reject contradictory input before any record write."""

import json
from dataclasses import replace
from datetime import UTC, datetime
from uuid import UUID

import pytest

from mp_crm.calculations.calendar_fields import calendar_fields
from mp_crm.presentation.calendar_values import event_payload
from mp_crm.presentation.entity_ui import entity_ui
from mp_crm.records.errors import ValueValidationError
from mp_crm.records.models import FieldDefinition, ObjectDefinition, RecordResult

HALF_HOUR = 30 * 60
TWO_DAYS = 2 * 86400
THREE_DAYS = 3 * 86400


def definition() -> ObjectDefinition:
    return ObjectDefinition(
        UUID(int=1),
        "Event",
        "name",
        tuple(
            FieldDefinition(
                UUID(int=index),
                key,
                kind,
                required=False,
                has_default=False,
                default=None,
            )
            for index, (key, kind) in enumerate(
                (
                    ("name", "short_text"),
                    ("start", "datetime"),
                    ("end", "datetime"),
                    ("duration", "duration"),
                    ("allDay", "boolean"),
                ),
                start=2,
            )
        ),
        json.dumps(
            {
                "ui": {
                    "recordViews": {
                        "calendar": {
                            "enabled": True,
                            "startField": "start",
                            "endField": "end",
                            "durationField": "duration",
                            "allDayField": "allDay",
                            "startHour": 6,
                        }
                    }
                }
            }
        ),
    )


TIMED: dict[str, object] = {
    "start": "2026-09-28T07:00:00Z",
    "end": "2026-09-28T08:00:00Z",
    "duration": 3600,
    "allDay": False,
}
FULL_DAY: dict[str, object] = {
    "start": "2026-09-27T21:00:00Z",
    "end": "2026-09-28T21:00:00Z",
    "duration": 86400,
    "allDay": True,
}


def test_inverse_calculations() -> None:
    result = calendar_fields(definition(), TIMED, {"duration": 1800}, "Europe/Moscow")
    assert result["end"] == "2026-09-28T07:30:00+00:00"
    result = calendar_fields(definition(), TIMED, {"end": "2026-10-01T07:00:00Z"})
    assert result["duration"] == THREE_DAYS
    result = calendar_fields(definition(), TIMED, {"start": "2026-09-29T08:00:00Z"})
    assert result["end"] == "2026-09-29T09:00:00+00:00"


def test_contradictory_interval_is_rejected() -> None:
    with pytest.raises(ValueValidationError, match="Duration must match"):
        calendar_fields(
            definition(),
            TIMED,
            {
                "start": "2026-09-28T07:00:00Z",
                "end": "2026-10-01T07:00:00Z",
                "duration": 1800,
            },
        )


@pytest.mark.parametrize(
    "changes",
    [
        {"start": 123},
        {"duration": "1800"},
        {"allDay": "true"},
        {"duration": -1},
        {"end": "2026-09-27T07:00:00Z"},
    ],
)
def test_invalid_input_is_rejected(changes: dict[str, object]) -> None:
    with pytest.raises(ValueValidationError):
        calendar_fields(definition(), TIMED, changes)


def test_manual_all_day_transitions() -> None:
    result = calendar_fields(definition(), TIMED, {"allDay": True}, "Europe/Moscow")
    assert result == {
        "start": "2026-09-27T21:00:00+00:00",
        "end": "2026-09-28T21:00:00+00:00",
        "duration": 86400,
        "allDay": True,
    }
    result = calendar_fields(definition(), FULL_DAY, {"allDay": False}, "Europe/Moscow")
    assert result == {
        "start": "2026-09-28T03:00:00+00:00",
        "end": "2026-09-28T03:30:00+00:00",
        "duration": 1800,
        "allDay": False,
    }


def test_drop_keeps_hour_and_resets_duration() -> None:
    result = calendar_fields(
        definition(),
        FULL_DAY,
        {
            "start": "2026-09-29T10:00:00Z",
            "end": "2026-09-30T10:00:00Z",
            "allDay": False,
        },
        "Europe/Moscow",
    )
    assert result["end"] == "2026-09-29T10:30:00+00:00"
    assert result["duration"] == HALF_HOUR


def test_duration_counts_calendar_days_across_dst() -> None:
    before: dict[str, object] = {
        "start": "2026-03-28T23:00:00Z",
        "end": "2026-03-29T22:00:00Z",
        "duration": 86400,
        "allDay": True,
    }
    result = calendar_fields(
        definition(), before, {"duration": 172800}, "Europe/Berlin"
    )
    assert result["end"] == "2026-03-30T22:00:00+00:00"
    assert result["duration"] == TWO_DAYS


def test_calendar_projects_days_without_an_end_mapping() -> None:
    model = definition()
    spec = entity_ui(model).calendar
    assert spec is not None
    start = datetime(2026, 3, 28, 23, tzinfo=UTC)
    record = RecordResult(
        "Event",
        UUID(int=10),
        1,
        start,
        start,
        None,
        {"start": start, "duration": 86400, "allDay": True},
    )
    event = event_payload(record, replace(spec, end_field=None), model, "Europe/Berlin")
    assert event is not None
    assert event["endExclusive"] == "2026-03-29T22:00:00Z"
    assert event["values"] == {
        "recordId": str(record.id),
        "start": "2026-03-28T23:00:00Z",
        "duration": 86400,
        "allDay": True,
        "createdAt": "2026-03-28T23:00:00Z",
        "updatedAt": "2026-03-28T23:00:00Z",
        "createdBy": None,
        "updatedBy": None,
    }


def test_calendar_values_omit_denied_audit_fields() -> None:
    model = definition()
    spec = entity_ui(model).calendar
    assert spec is not None
    start = datetime(2026, 11, 28, 10, tzinfo=UTC)
    record = RecordResult(
        "Event",
        UUID(int=10),
        1,
        start,
        start,
        None,
        {"start": start, "duration": 3600, "allDay": False},
        created_by=UUID(int=20),
        hidden_envelope_fields=("createdAt", "createdBy"),
    )
    event = event_payload(record, replace(spec, end_field=None), model)
    assert event is not None
    assert event["values"] == {
        "recordId": str(record.id),
        "start": "2026-11-28T10:00:00Z",
        "duration": 3600,
        "allDay": False,
        "updatedAt": "2026-11-28T10:00:00Z",
        "updatedBy": None,
    }
