# Resource calendars and reservations in Go

Use the [record API](RECORDS.md#go-record-api) for resource discovery, configuration, sections and weekly hours. Use the browser planning commands below to change reservations. A booking and its occupancy rows form a single versioned unit. Generic mutation, draft validation, archive, restore and direct membership changes cannot bypass the command boundary. The object catalog, schema and row capabilities expose these records for reading. Standard retention can purge inactive rows.

## Configuration

- `ResourceSection` groups resources by name. Set `PlanningResource.sectionId` to place a resource in a section.
- `PlanningResource` requires `name`, `kind` (`place`, `equipment` or `person`), an IANA `timeZone` and an integer `capacity`. Capacity limits simultaneous units. Optional `wipLimit` limits the number of simultaneous reservations independently. All quantities and limits are between 1 and 1,000,000.
- A person resource may link its `contactId` to a human `User`. Only one active person resource can represent that account. Selecting this resource as the performer assigns its linked user to the task. Service identities cannot be performers.
- Each `ResourceWorkingHours` record names a local weekly window with `resourceId`, ISO `weekday` (Monday 1 through Sunday 7), `startMinute` and exclusive `endMinute` in the range from 0 to 1440. Split overnight shifts at midnight. The union of the windows defines working time. Without any active windows the resource is open all week.

All request intervals use RFC 3339 instants with explicit offsets and at most microsecond precision, with a maximum span of 366 days. The start is included and the end excluded. Adjacent reservations can share an endpoint. The calendar converts local windows separately for each UTC offset in effect. Skipped local minutes supply no capacity. A repeated minute can be booked at either of its actual instants.

## Browser operations

Send JSON with the session cookie and CSRF header to `POST /api/web/planning/` followed by the operation. Read requests do not take an idempotency key. Calendar and backlog accept optional `limit` and `cursor` using ordinary record query pagination. The generated browser OpenAPI contains the complete schemas.

| Operation | Input | Result |
| --- | --- | --- |
| `availability` | `start`, `end`, positive `durationSeconds`, `requirements` with `resourceId` and `quantity` | Array of maximal shared free intervals at least as long as requested, in UTC |
| `calendar` | `start`, `end`, `resourceIds` | Page of readable `Occupancy` rows overlapping the range, ordered by start |
| `backlog` | Optional pagination | Page of accessible open or in-progress tasks missing either schedule endpoint |
| `assignments` | `taskId` | Page containing the accessible `Booking` for the task, or an empty page |
| `reservations/create` | New reservation | 201 with the saved `Booking` record |
| `reservations/change` | Complete replacement including booking `id` and `version` | 200 with the new `Booking` record |
| `reservations/release` | Booking `id`, `version` and, for a linked task, `taskVersion` | 204 after release |

For example, to reserve two seats, send this body to `reservations/create` with a fresh `Idempotency-Key`.

```json
{
  "name": "Workshop",
  "start": "2026-03-02T10:00:00+03:00",
  "end": "2026-03-02T11:00:00+03:00",
  "allocations": [
    {
      "resourceId": "bbdfca37-fae4-4009-bb38-67b7abdb91b6",
      "resourceVersion": 4,
      "quantity": 2
    }
  ]
}
```

Select 1 to 100 distinct resources for a query or booking. Each allocation creates one occupancy with its own `resourceId`, `bookingId`, `quantity`, `start` and `end`. The optional allocation `window` contains a shorter `start` and `end` inside the reservation. Omitting it allocates the entire interval. On change, submit the entire desired set of allocations. Removed allocations release their resources. A quantity-only change also advances the parent version.

## Task consistency

Include `taskId` and the current `taskVersion` to schedule an existing [task](GO_TASKS.md). A task may have one active booking. Its link remains fixed during edits. The command sets task start, end and whole-second duration. Optional `taskStatus` can set `open` or `in_progress`. A `performerId` identifies an allocated person resource covering the full interval. Omitting a previously selected performer on change clears the corresponding assignment.

Every resource in `TaskBoard.resources` is required for the full task interval. Use an unscheduled task in the backlog, then create its booking with all required resources. A conflicting direct change to a task schedule, board, performer identity or working hours fails atomically. Use the change command to reschedule. Release removes the schedule of an active task. A closed task retains its historical dates and cannot be rescheduled through this command.

## Authorization and concurrency

Calendar rows, relation identities and task details use record and field permissions. Availability requires read access to each resource and its capacity, time zone and WIP limit. It includes all occupied capacity, even for private bookings. It returns free intervals only. Neither conflict errors nor availability identify competing records. The command applies normal graph permissions to each create, update and deletion, including task assignment and links. Reads and changes run against one published catalog and one database snapshot.

A free interval is advisory. Each write locks the union of the old and new resources in UUID order, checks submitted versions and rechecks the resulting occupancy set in the same serializable transaction. Capacity, working windows, task constraints, board requirements and WIP must all pass before commit. PostgreSQL serialization retries rebuild the decision against a fresh snapshot. A competing claim or stale version can produce HTTP 409. Refresh the records and availability before submitting a changed command.

All three write operations require an `Idempotency-Key`. Reuse it with the identical operation and body when retrying after an uncertain response. The transaction stores the result together with the write. A different command must use a new key.
