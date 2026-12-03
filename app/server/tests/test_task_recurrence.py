from datetime import UTC, date, datetime
from typing import Literal

import pytest

from mp_crm.records.errors import ValueValidationError
from mp_crm.records.task_recurrence import (
    CalendarRepeatRule,
    CompletionRepeatRule,
    task_repeat_rule,
)


def test_calendar_repeat_follows_weekdays_and_interval_from_the_anchor() -> None:
    rule = CalendarRepeatRule(
        mode="scheduled",
        timeZone="Europe/Moscow",
        unit="week",
        interval=2,
        weekdays=(4, 0, 2),
    )
    monday = datetime(2027, 1, 4, 6, tzinfo=UTC)
    wednesday = datetime(2027, 1, 6, 6, tzinfo=UTC)
    friday = datetime(2027, 1, 8, 6, tzinfo=UTC)
    assert rule.next_due(monday, monday) == wednesday
    assert rule.next_due(monday, wednesday) == friday
    assert rule.next_due(monday, friday) == datetime(2027, 1, 18, 6, tzinfo=UTC)


def test_month_and_year_clamp_without_losing_the_original_day() -> None:
    monthly = CalendarRepeatRule(mode="scheduled", timeZone="UTC", unit="month")
    january = datetime(2027, 1, 31, 9, tzinfo=UTC)
    february = datetime(2027, 2, 28, 9, tzinfo=UTC)
    assert monthly.next_due(january, january) == february
    assert monthly.next_due(january, february) == datetime(2027, 3, 31, 9, tzinfo=UTC)
    yearly = CalendarRepeatRule(mode="scheduled", timeZone="UTC", unit="year")
    leap_day = datetime(2024, 2, 29, 9, tzinfo=UTC)
    assert yearly.next_due(leap_day, leap_day) == datetime(2025, 2, 28, 9, tzinfo=UTC)
    assert yearly.next_due(leap_day, february) == datetime(2028, 2, 29, 9, tzinfo=UTC)


def test_daily_repeat_keeps_wall_time_after_a_dst_gap() -> None:
    rule = CalendarRepeatRule(mode="scheduled", timeZone="Europe/Berlin", unit="day")
    before = datetime(2027, 3, 27, 1, 30, tzinfo=UTC)  # 02:30 local
    gap = datetime(2027, 3, 28, 1, 30, tzinfo=UTC)  # 03:30 local
    assert rule.next_due(before, before) == gap
    assert rule.next_due(before, gap) == datetime(2027, 3, 29, 0, 30, tzinfo=UTC)


def test_end_date_is_inclusive_in_the_rule_time_zone() -> None:
    rule = CalendarRepeatRule(
        mode="scheduled",
        timeZone="Europe/Moscow",
        unit="day",
        until=date(2027, 1, 8),
    )
    anchor = datetime(2027, 1, 6, 21, tzinfo=UTC)
    last = datetime(2027, 1, 7, 21, tzinfo=UTC)
    assert rule.next_due(anchor, anchor) == last
    assert rule.next_due(anchor, last) is None
    after_completion = CompletionRepeatRule(
        mode="after_completion", timeZone="Europe/Moscow", until=date(2027, 1, 8)
    )
    assert after_completion.includes(last)
    assert not after_completion.includes(datetime(2027, 1, 8, 21, tzinfo=UTC))


def test_weekday_selection_must_belong_to_a_weekly_rule() -> None:
    with pytest.raises(ValueValidationError, match="distinct weekdays"):
        CalendarRepeatRule(
            mode="scheduled", timeZone="UTC", unit="month", weekdays=(0,)
        )


def test_task_due_date_selects_the_allowed_series_mode() -> None:
    completion = {"mode": "after_completion", "timeZone": "UTC"}
    scheduled = {"mode": "scheduled", "timeZone": "UTC", "unit": "day"}
    due = datetime(2027, 1, 8, 8, tzinfo=UTC)
    assert isinstance(task_repeat_rule(completion, None), CompletionRepeatRule)
    assert isinstance(task_repeat_rule(scheduled, due), CalendarRepeatRule)
    with pytest.raises(ValueValidationError, match="Undated tasks"):
        task_repeat_rule(scheduled, None)
    with pytest.raises(ValueValidationError, match="Undated tasks"):
        task_repeat_rule(completion, due)
    with pytest.raises(ValueValidationError, match="end date"):
        task_repeat_rule({**scheduled, "until": "2027-01-07"}, due)


@pytest.mark.parametrize(("position", "anchor_day"), [(4, 22), (-1, 29)])
def test_monthly_weekday_uses_the_original_weekday(
    position: Literal[4, -1], anchor_day: int
) -> None:
    rule = CalendarRepeatRule(
        mode="scheduled", timeZone="UTC", unit="month", monthPosition=position
    )
    first = datetime(2026, 10, anchor_day, 9, tzinfo=UTC)
    assert rule.next_due(first, first) == datetime(2026, 11, 26, 9, tzinfo=UTC)
