# Resource calendars and reservations in Go

Use the [record API](RECORDS.md#go-record-api) for resource discovery, configuration, sections and weekly hours. Use the browser planning commands below to change reservations. A booking and its occupancy rows form a single versioned unit. Generic mutation, draft validation, archive, restore and direct membership changes cannot bypass the command boundary. The object catalog, schema and row capabilities expose these records for reading. Standard retention can purge inactive rows.

## Configuration

- `ResourceSection` is a resource category. Assign a resource directly to one category with `PlanningResource.sectionId`. A category with a `kind` accepts resources of that kind. Existing categories can remain untyped.
- `PlanningResource` requires `name`, `kind` (`place`, `equipment` or `person`), an IANA `timeZone` and an integer `capacity`. Capacity limits simultaneous units. Optional `wipLimit` limits the number of simultaneous reservations independently. Quantities, capacity and reservation limits are between 1 and 1,000,000.
- A person resource represents one role. Several roles can link their `contactId` to the same human `User`. Select the specific role to assign its linked user to a booked task. A role without a linked account has its own calendar and cannot supply the task assignee. Service identities cannot be performers.
- Each `ResourceWorkingHours` record names a local weekly window with `resourceId`, ISO `weekday` (Monday 1 through Sunday 7), `startMinute` and exclusive `endMinute` in the range from 0 to 1440. Split overnight shifts at midnight. The union of the windows defines working time. Without any active windows the resource is open all week.

All request intervals use RFC 3339 instants with explicit offsets and at most microsecond precision, with a maximum span of 366 days. The start is included and the end excluded. Adjacent reservations can share an endpoint. The calendar converts local windows separately for each UTC offset in effect. Skipped local minutes supply no capacity. A repeated minute can be booked at either of its actual instants.

### Ongoing work and attendance

For people, use the category's `requiresPresence` setting to distinguish ongoing work from scheduled attendance. A true value selects attendance. A false value selects ongoing work, so availability returns no free intervals and reservations fail for a resource in that category. An unset mode supports both uses. Changing the mode or moving a role into an ongoing-work category fails if an active booking would become invalid. Releasing a reservation keeps its historical record.

| Mechanism | What counts | Scope |
| --- | --- | --- |
| `taskWipLimit` | Active tasks in `in_progress` requesting this role through `Task.requestedPerformers` in WIP mode | Per role, independent of dates |
| `capacity` and `wipLimit` | Units and concurrent bookings in explicit occupancy windows | Per resource and interval |
| Attendance | Distinct bookings with overlapping occupancy windows for the same person | Across all roles linked to one user |

The category's explicit mode takes precedence. An ongoing-work category counts every active request for the role. An attendance category counts no requests towards work in progress. For a role without a category mode, `TaskType.personMode` determines whether to count the task. The value `wip` counts, `booking` and `none` skip the count. Tasks without a type use `wip`.

An optional `ResourceSection.wipLimit` of at least one sets a default and upper bound for **each** resource in that category. For people in an ongoing-work category it applies to `PlanningResource.taskWipLimit`. For scheduled attendance, places and equipment it applies to `PlanningResource.wipLimit`. Each member can use a smaller individual limit. Leaving both applicable limits unset removes that WIP bound. An individual `taskWipLimit` of zero prevents active work. With a category limit of three, two arrangers can each work on three active tasks.

Each eligible requested role has its own active task count. A task's assignee alone selects no role. A month of arranging can run alongside mixing for the same account. Only an explicit reservation occupies the user's time, so that person can also attend a recording session.

Two overlapping recording sessions for the same user conflict even if they select different roles. One session can include multiple roles of that user. The calendar merges overlapping allocations within that booking and preserves gaps between separate windows. Every role must still meet its own working hours and quantity constraints.

### Planning views

In Tasks, readers of resource categories and resources see the **Resources** section. Its plus action creates a category when the reader has creation rights on `ResourceSection`. Select people, places or equipment and set an optional per-resource maximum. New resource drafts opened from the category use its identity and type. Editing the category or moving a member rechecks existing limits and bookings in the same transaction. Lowering a maximum below an explicit member limit or the current load fails.

A category opens a list. The timeline and calendar share its page of up to 50 resources. This keeps the per-role membership predicates within the query budget. For ongoing work, both views show visible requested tasks with a start and end. Unscheduled work remains in the task list and still counts toward WIP when in progress. For scheduled resources the views show reservations.

The task workspace, booking choices and calendars use the visible category name alongside a resource name to distinguish different roles for one person. Category views use only the displayed page of accessible members in the list, calendar and timeline. A resource with `showInCalendar: false` stays out of the default calendar selection and can still be selected explicitly. The booking picker, schedule and occupancy requests skip visible ongoing-work roles. The server enforces the category mode even when its settings are hidden from the viewer.

In the combined Gantt view, each role of a person with multiple roles has its own lane. A task with one readable requested role appears there when the assignee matches the role's user or the task has no assignee. An ambiguous assignment stays on a separate user lane. The assignment command accepts user identities only. Moving dates on a role lane preserves the existing assignee.

### Per-resource booking permissions

The [role matrix](ACL.md) grants booking independently of resource administration. For each operation a direct or group role can supply the right unless that role excludes the resource. A role that only contributes read access cannot grant a reservation write. The [PostgreSQL adapter](../../mp-backend/internal/postgres/booking_access.go) combines these grants with the existing resource lists. The same checks cover people, places and equipment. They leave ongoing-work limits independent of reservation capacity.

A readable `PlanningResource` may have `bookingRestricted: true`. Configuration remains governed by the resource ACL. Booking controls exclude that row from new and restored selections. The task resource picker and writes check new requests without clearing pre-existing links. The calendar and availability operations reject a request containing a restricted resource. The backlog requires at least one eligible resource on a manual board and the full set on an automatic board. Booking and occupancy queries filter out the whole reservation if one active allocation is unavailable.

A restricted reservation leaves the task visible under the normal task ACL. Its projected schedule fields carry `ruleStates.editable=false`. Before applying a schedule or deadline change the task validator checks all active allocations in the transaction, including coordinated previews and edits. Unauthorized changes fail atomically. Other task edits keep their normal permissions.

The standard `PlanningResource` card supports two independent lists of users. Both apply **in addition to** the [record ACL](ACL.md) for all objects involved.

| Resource setting | Effect |
| --- | --- |
| `bookingUsers` or `allBookingUsers: true` | Allow the listed users or everyone to reserve the resource. To change or release an existing standalone reservation, the booker must have created it. For a linked task, the task creator or its current assignee qualifies. |
| `managers` or `allManagers: true` | Allow the listed users or everyone to book and manage other people's reservations on this resource. The resource creator and administrator also qualify. |

Set both flags to `false` to limit booking to the explicit lists, the resource creator and administrators. An empty list grants no access. On creation the graph writer initializes an omitted `allBookingUsers` to true only when the caller supplied no `bookingUsers` list. Even an explicit empty list starts restricted. An omitted `allManagers` grants no additional management permission. The initial booking flag is a system value so the same policy applies to creators who cannot edit protected fields. Resource imports use the graph writer for this reason.

Pre-upgrade Go resources with neither flag set and no list entries retain their original record permissions. The first list edit on an unconfigured resource initializes `allBookingUsers` to false unless explicitly supplied. Removing the last member cannot revert it to the pre-upgrade state. The [v1 restore adapter](GO_LEGACY_IMPORT.md) always writes both flags, treating missing or null values as false. It remaps list entries using the same account mapping as other User relations. A converted `bookingAccess` section uses these four card fields.

All four fields use [protected field access](ACL.md#protected-field-values). Setting an everyone flag also requires permission to write and relate its matching list. Being a booker or manager grants no right to change these settings. Readers without field access receive no list identities or flags. As for any protected field, a shared layout requiring inaccessible fields is unavailable to that reader.

The reservation command checks all original and requested resources together after acquiring their locks. Replacing an allocation must pass the check on the resource being released as well. If a single check fails the entire command fails without changing the task or reservation. Reading the calendar and checking free intervals remain separate operations, so an available interval does not establish a right to reserve it.

## Browser operations

Send JSON with the session cookie and CSRF header to `POST /api/web/planning/` followed by the operation. Read requests do not take an idempotency key. Calendar and backlog accept optional `limit` and `cursor` using ordinary record query pagination. The generated browser OpenAPI contains the complete schemas.

| Operation | Input | Result |
| --- | --- | --- |
| `availability` | `start`, `end`, positive `durationSeconds`, `requirements` with `resourceId` and `quantity` | Array of maximal shared free intervals at least as long as requested, in UTC |
| `calendar` | `start`, `end`, `resourceIds` | Page of readable `Occupancy` rows overlapping the range, ordered by start |
| `backlog` | Optional pagination and either `sourceObject` or `listId` | Page of accessible open or in-progress tasks without an active booking |
| `assignments` | `taskId` | Page containing the accessible `Booking` for the task, or an empty page |
| `reservations/create` | New reservation | 201 with the saved `Booking` record |
| `reservations/change` | Complete replacement including booking `id` and `version` | 200 with the new `Booking` record |
| `reservations/release` | Booking `id`, `version` and, for a linked task, `taskVersion` | 204 after release |

With or without a source selector, the [backlog query](../../mp-backend/internal/postgres/resource_queries.go) requires a visible task board with configured resources. It checks for an active booking before pagination, including bookings the caller cannot read. Released bookings do not count. Requested dates remain visible under normal field permissions and do not affect availability. A role limited to ongoing work cannot make a board eligible.

Source switches control which additional filters the user can select. A CRM source must be readable, accept task contexts and enable both `tasksEnabled` and `bookingEnabled`. The object catalog exposes eligible sources. The filter uses the same workspace placement and visible context rules as the CRM task list. A list source must be readable with `TaskList.bookingEnabled` set to true. Cursors are specific to the source. Selecting a source does not change any resource permissions.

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

The [board editor](../../mp-frontend/src/workspace/TaskBoards.tsx) configures the set of resources allowed for tasks on that board in `TaskBoard.resources`. Without a board or with an empty set, a task cannot receive a new booking. The [card and booking dialog](../../mp-frontend/src/workspace/useBoardResources.ts) read the visible board and its accessible resource links. The task card hides the resources tab when there are no choices. Standalone bookings remain independent of boards. When a task is preselected, focus starts on the booking dialog. Escape closes it immediately. Tab moves focus into the booking name and reveals its privacy notice. While that notice is open, Escape dismisses the notice first.

A task's `resources` widget groups requests with actual bookings. `requestedPerformers` accepts person resources. `requestedResources` accepts places and equipment. These are standard many-valued relations with their own field and record permissions. The same kind checks apply to imported links and later changes of resource kind. Saving requests alone leaves the assignee and calendar unchanged.

The [task card](../../mp-frontend/src/workspace/TaskResources.tsx) offers a new booking for an active task after `assignments` returns a complete empty page. A failed read offers a refresh. An existing booking can be edited or released, with release alone available on a closed task. The page covers only visible reservations. The unique task index on [Booking](../../mp-backend/resources/metadata/definition/objects/Booking.json) prevents a second reservation even when the first is private or was just created by another user.

Manual mode (the default) permits a subset of the board’s resources. A new reservation preselects eligible requested resources except roles in visible ongoing-work categories. With `TaskBoard.autoBooking=true`, every board resource must cover the full interval. The dialog keeps the task fixed, checks availability and submits the user's chosen allocations using the task version captured at opening. Editing or releasing an existing booking uses its saved allocations and versions. The task card refreshes the visible booking and occupancy windows after a successful command.

[Automatic scheduling](../../mp-backend/internal/postgres/reservations.go) uses the final task graph in the record transaction and in the coordinated preview. Creating an open or in-progress task, changing its start or end, or moving it to an automatic board triggers a reservation when the interval is positive, the board has resources and the task has no active booking. The transaction checks access to the full set, reserves one unit per resource under one booking and uses the readable board name to avoid exposing a private task title. Explicit reservations, [repeat occurrences](GO_TASKS.md#recurrence-and-reminders) and workflow bookings retain their own allocation choices. Existing bookings require a versioned reservation change.

If the calendar cannot accommodate the set, the entire transaction rolls back. HTTP 400 carries a `task_booking_busy` issue for the affected task, without identifying competing bookings. The user can change the time or keep the requested interval in the backlog. For the latter, submit `bookingBacklog: true` beside `values` on a Task create or update, beside `revision` on draft save, or on the individual change for `/tasks/preview` and `/tasks/apply`. This choice is part of the idempotent command. If the reply to saving a draft is lost, [both editors](../../mp-frontend/src/workspace/useDraftSave.ts) preserve the choice on an explicit retry for the same session, draft, revision and task context. A definitive rejection clears it. The server rechecks eligibility for the booking backlog, even if the board has changed between manual and automatic. The choice cannot release an existing booking. The backlog uses the absence of a booking, with no extra task flag. Unrelated edits leave the requested dates available for later confirmation.

Include `taskId` and the current `taskVersion` to schedule an existing [task](GO_TASKS.md). A task may have one active booking. Its link remains fixed during edits. The command sets task start, end and whole-second duration. Optional `taskStatus` can set `open` or `in_progress`.

The [list settings dialog](NAVIGATION.md#task-lists-and-folders) controls whether the list is available as a booking source. Users with update rights on `TaskBoard` can edit the selected board on the **Boards** tab. Changes to the booking mode, resource selection and board limits apply to all tasks on that board.

[Final graph checks](../../mp-backend/internal/postgres/resource_checks.go) reject allocations outside the allowed set when writing a booking, changing a task’s board, deleting a board or changing its booking rules. Changing a board to require resources must preserve coverage of its scheduled active tasks. A conflicting direct change to a task schedule, board, performer identity or working hours fails atomically. Use the change command to reschedule. Release removes the schedule of an active task. A closed task retains its historical dates and cannot be rescheduled through this command.

The [catalog upgrade](../../mp-backend/internal/postgres/task_board_upgrade.go) marks boards with previously required resources as automatic once, without changing task dates or allocations. Archive restore also retains older bookings outside the allowed set. They remain on the calendar and can be explicitly released. Unrelated task edits preserve them. To change such a booking, first make its resources eligible.

### Synchronizing the task assignee

The [booking dialog](../../mp-frontend/src/workspace/BookingDialog.tsx) uses the existing `performerId` link to enable synchronization. The selected role must cover the full interval and link to a readable user eligible for the task. The command assigns that user. A booking without a performer leaves the task assignee independent. When editing a synchronized booking, send `keepAssignee: true` without `performerId` to turn synchronization off while retaining the assignment. Omitting both still clears the previous assignment. The submitted allocation set determines which resources remain booked.

The [assignment check](../../mp-backend/internal/postgres/booking_assignee.go) runs in the task transaction. Replacing a synchronized assignee requires permission to manage the booking and all its resources. The initial attempt rolls back with HTTP 400 and a `task_rebook` issue identifying the task. Its `params` supply `boardId`, `bookingId` and `bookingVersion`. The [confirmation dialog](../../mp-frontend/src/workspace/TaskRebooking.tsx) offers eligible roles on the board linked to the new user. It preselects a unique match and previews the replacement. Cancellation leaves both records unchanged.

For a task PATCH or a change in `/tasks/preview` or `/tasks/apply`, send `rebook` alongside `values.assigneeId` and the original task version. Its `booking` and `performer` each contain an `id` and a `version`. Use a new idempotency key for the confirmed write. The server checks the booking and role versions, board membership, access and calendar constraints again. A conflict rolls back the whole command. A retry of the identical confirmed command uses the same key. A [list access change](GO_TASKS.md#visibility-and-assignments) collects these choices per task within the list command.

Clearing the assignee releases just the synchronized role. If no allocations remain, the booking closes and the task retains its desired interval. Other allocations keep their versions, quantities and windows. This also applies on automatic boards. The automatic full-set check still applies to explicit booking commands, board changes and moves. An unrelated edit or archive restore preserves a released role's vacancy. When the [last read grant is lost](GO_TASKS.md), the server releases the exact former assignee's occupancy as part of revocation, independently of the permission editor's booking rights. Both paths record changes before the replay revision is saved.

## Authorization and concurrency

Calendar rows, relation identities and task details use record and field permissions. Availability requires read access to each resource and its capacity, time zone and WIP limit. It includes all occupied capacity, even for private bookings. It returns free intervals only. Neither conflict errors nor availability identify competing records. The command applies normal graph permissions to each create, update and deletion, including task assignment and links. Reads and changes run against one published catalog and one database snapshot.

The browser detail of a booking can include `bookingActions` with `update` and/or `delete` for reservation commands. Missing actions mean read-only. Command hints check the saved resource set, linked task, responsibility and row permissions. The server authorizes the entire replacement again at write time. Calendar and Timeline share the [booking dialog](../../mp-frontend/src/workspace/BookingDialog.tsx). Opening it shows readable details. Release requires a second confirmation.

For an edit, supply both `bookingId` and `bookingVersion` to `availability`. The server checks edit access and the saved version before excluding just that booking from resource and attendance loads. The [client](../../mp-frontend/src/workspace/booking-model.ts) intersects the possible shifts for each distinct allocation window over the next seven days, bounded by the maximum query range. Choosing a start shifts all windows without reserving capacity.

A free interval is advisory. Each write locks the union of the old and new resources in UUID order, checks submitted versions and rechecks the resulting occupancy set in the same serializable transaction. Attendance checks lock affected user rows in UUID order so that changes through different roles contend for the same account. The same calendar check covers changes to the linked user. Capacity, working windows, task constraints, board requirements, attendance and WIP must all pass before commit. PostgreSQL serialization retries rebuild the decision against a fresh snapshot. Browser HTTP 409 distinguishes `booking_busy`, `booking_outside_hours` and `record_version_conflict`. The editor keeps the draft and requests alternatives for calendar conflicts. A version conflict blocks submission. Refresh shows the current booking, its readable task and the changed resources alongside the draft without replacing its original versions. For allocations shorter than the booking the editor intersects the allowed time shifts for all windows, preserving the offsets, quantities and durations.

All three write operations require an `Idempotency-Key`. Reuse it with the identical operation and body when retrying after an uncertain response. The transaction stores the result together with the write. A different command must use a new key.
