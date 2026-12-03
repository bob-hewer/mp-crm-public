"""Exact UTC occupancy windows around civil-time changes."""

from datetime import datetime
from zoneinfo import ZoneInfo

from mp_crm.records.resource_intervals import Interval, working_windows


def at(value: str) -> datetime:
    return datetime.fromisoformat(value + "+00:00")


def test_fold_has_two_separate_windows_and_spring_gap_is_empty() -> None:
    zone = ZoneInfo("Europe/Berlin")
    autumn = Interval(at("2027-10-31T00:00"), at("2027-10-31T04:00"))
    assert working_windows(autumn, ["7 02:10-02:20"], zone) == [
        Interval(at("2027-10-31T00:10"), at("2027-10-31T00:20")),
        Interval(at("2027-10-31T01:10"), at("2027-10-31T01:20")),
    ]
    spring = Interval(at("2027-03-28T00:00"), at("2027-03-28T04:00"))
    assert working_windows(spring, ["7 02:10-02:20"], zone) == []
    assert working_windows(spring, ["7 02:30-03:20"], zone) == [
        Interval(at("2027-03-28T01:00"), at("2027-03-28T01:20"))
    ]
