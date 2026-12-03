"""A candidate must fit the room and every offset allocation in the session."""

from dataclasses import replace
from datetime import UTC, datetime, timedelta
from uuid import uuid4

from mp_crm.core.access.booking_slots import BookedSession, available_starts
from mp_crm.orm.resource_calendar import ReservedInterval, ResourceTarget
from mp_crm.records.resource_intervals import Interval


def test_alternative_preserves_allocation_offsets_and_shared_contact_capacity() -> None:
    monday = datetime(2027, 1, 4, tzinfo=UTC)
    hour = timedelta(hours=1)

    def window(start: int, end: int) -> Interval:
        return Interval(monday + start * hour, monday + end * hour)

    session, task = uuid4(), uuid4()
    studio = ResourceTarget(
        uuid4(),
        "PlanningResource",
        "Room",
        uuid4(),
        "Rooms",
        "place",
        1,
        "UTC",
        ("1 09:00-18:00",),
        shown=True,
        reserve=True,
        manage=True,
        version=1,
        contact=None,
    )
    contact = uuid4()
    performer = replace(
        studio,
        id=uuid4(),
        key="Performer",
        kind="person",
        contact=contact,
        hours=("1 12:00-16:00",),
    )
    whole = ReservedInterval(
        uuid4(), 1, studio.id, None, window(9, 11), 1, session, task, "", None
    )
    second = replace(
        whole, id=uuid4(), target=performer.id, contact=contact, interval=window(10, 11)
    )
    booked = BookedSession(session, task, window(9, 11), (whole, second))
    other_role = replace(
        second,
        id=uuid4(),
        target=uuid4(),
        task=None,
        booking=None,
        interval=window(12, 14),
    )
    times = available_starts(
        booked,
        window(10, 18),
        {studio.id: studio, performer.id: performer},
        [whole, second, other_role],
        None,
    )
    assert times[0] == monday + 13 * hour
    assert booked.moved(times[0]).slots[1].interval == window(14, 15)
