"""Release future resource use when the authenticated operator confirms completion."""

from datetime import UTC, datetime
from uuid import UUID

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.reservation_records import ReservationRecords
from mp_crm.core.access.resource_calendar import ResourceCalendar
from mp_crm.records.resource_booking import reservation_write


class BookingCompletion:
    def __init__(self, calendar: ResourceCalendar, records: ReservationRecords) -> None:
        self.calendar, self.records = calendar, records

    async def confirm(
        self, actor: UUID, task: UUID, *, requested: bool, closing: bool
    ) -> None:
        if requested and closing:
            await self.release(actor, task)

    async def release(self, actor: UUID, task: UUID) -> None:
        now = datetime.now(UTC)
        store = self.calendar.store
        slots = [s for s in await store.slots(task=task) if s.interval.end > now]
        if not slots:
            return
        targets = await self.calendar.targets(actor, {s.target for s in slots})
        await store.lock_ids({s.target for s in slots} | {s.pool for s in slots})
        if not all(
            [await self.calendar.editable(actor, targets[s.target], s) for s in slots]
        ):
            raise AccessDeniedError
        bookings = {s.booking for s in slots if s.booking}
        with reservation_write():
            for slot in slots:
                if slot.interval.start >= now:
                    await self.records.writer.archive(
                        "Occupancy", slot.id, slot.version, actor_id=actor
                    )
                else:
                    await self.records.writer.update(
                        "Occupancy",
                        slot.id,
                        slot.version,
                        {"scheduledEndAt": now.isoformat()},
                        actor_id=actor,
                    )
            for booking in sorted(bookings):
                row = await store.record("Booking", booking)
                if row is None:
                    continue
                if not await store.slots(reservation=booking):
                    await self.records.writer.archive(
                        "Booking", booking, row.version, actor_id=actor
                    )
                else:
                    await self.records.writer.update(
                        "Booking",
                        booking,
                        row.version,
                        {"scheduledEndAt": now.isoformat()},
                        actor_id=actor,
                    )
