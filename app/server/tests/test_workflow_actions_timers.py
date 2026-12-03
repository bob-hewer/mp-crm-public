from datetime import UTC, datetime, timedelta, timezone
from uuid import uuid4

import pytest
from pydantic import ValidationError

from mp_crm.core.workflows.actions import Action, Placement, ordered_actions
from mp_crm.core.workflows.timer_models import (
    FieldDateSettings,
    ScheduleSettings,
    date_instant,
    next_schedule,
)
from mp_crm.core.workflows.timers import field_due_at, occurrence_key


def test_interval_skips_missed_slots_and_date_only_has_explicit_offset() -> None:
    schedule = ScheduleSettings.model_validate(
        {
            "actorId": str(uuid4()),
            "startAt": "2026-09-23T09:00:00+03:00",
            "intervalSeconds": 3600,
        }
    )
    assert next_schedule(
        schedule, datetime(2026, 9, 23, 8, 30, tzinfo=UTC)
    ) == datetime(2026, 9, 23, 9, tzinfo=UTC)
    settings = FieldDateSettings.model_validate(
        {"actorId": str(uuid4()), "fieldKey": "due", "timezoneOffsetMinutes": 180}
    )
    assert date_instant("2026-09-23", settings) == datetime(2026, 9, 22, 21, tzinfo=UTC)


def test_action_modes_positions_and_semantic_scope() -> None:
    left = Action(
        key="left",
        label="Left",
        object_key="Contact",
        scope="object",
        position=-10,
    )
    right = Action(
        key="right",
        label="Right",
        object_key="Contact",
        scope="object",
        position=10,
    )
    api = Action(
        key="api",
        label="API",
        object_key="Contact",
        mode="api",
        scope="object",
    )
    assert ordered_actions((right, api, left), "list") == (left, right)
    assert left.visible_at("calendar")
    assert left.visible_at("object")
    assert not left.visible_at("record")
    assert Placement(surface="relation.items", position=0).surface == "relation.items"
    with pytest.raises(ValidationError):
        Placement(surface="list", position=101)


def test_action_cosmetics_round_trip_without_changing_availability() -> None:
    action = Action(
        key="test",
        label="Test",
        object_key="Contact",
        variant="soft",
        scope="record",
        icon_only=True,
    )
    assert Action.model_validate(action.model_dump()) == action
    assert Action.model_validate(action.model_dump() | {"grouped": False}) == action
    assert "grouped" not in action.model_dump()
    assert action.visible_at("record")
    assert action.visible_at("compact")
    assert action.visible_at("modal")
    assert not action.visible_at("list")
    with pytest.raises(ValidationError):
        Action.model_validate(action.model_dump() | {"variant": "unsafe"})
    with pytest.raises(ValidationError):
        Action.model_validate(action.model_dump() | {"target": None})


@pytest.mark.parametrize(
    ("target", "scope", "surfaces"),
    [
        ("entity", "object", ("list", "kanban", "calendar", "object")),
        ("record", "record", ("record", "compact", "modal")),
        ("selection", "selection", ("bulk", "selection")),
    ],
)
def test_legacy_target_migrates_to_one_exclusive_scope(
    target: str, scope: str, surfaces: tuple[str, ...]
) -> None:
    action = Action.model_validate(
        {
            "key": "old",
            "label": "Old",
            "object_key": "Contact",
            "target": target,
            "placements": [
                {"surface": "list", "position": -7},
                {"surface": "record", "position": 23},
            ],
        }
    )
    assert action.scope == scope
    assert action.position == (23 if target == "record" else -7)
    assert all(action.visible_at(surface) for surface in surfaces)
    assert "placements" not in action.model_dump()
    assert "target" not in action.model_dump()
    assert Action.model_validate(action.model_dump()) == action
    with pytest.raises(ValueError, match="disagree"):
        Action.model_validate(
            action.model_dump()
            | {"target": "entity" if scope != "object" else "record"}
        )


def test_date_offsets_are_instants_and_rescheduling_changes_identity() -> None:
    value = datetime(2026, 9, 22, 15, tzinfo=timezone(timedelta(hours=3)))
    assert field_due_at(value, -3600) == datetime(2026, 9, 22, 11, tzinfo=UTC)
    version, record = uuid4(), uuid4()
    key = occurrence_key(version, record, "dueAt", value)
    assert key == occurrence_key(version, record, "dueAt", value.astimezone(UTC))
    assert key != occurrence_key(version, record, "dueAt", value + timedelta(days=1))
    with pytest.raises(ValueError, match="timezone"):
        field_due_at(value.replace(tzinfo=None))
