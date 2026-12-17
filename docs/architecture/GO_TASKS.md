# Tasks in Go

[Task](../../mp-backend/resources/metadata/definition/objects/Task.json), TaskList, TaskFolder, TaskBoard and TaskType are [service-only factory objects](GO_METADATA.md#factory-protection). Use the ordinary [record API](RECORDS.md#go-record-api) for cards, lists, metadata, comments, files, history and versioned writes on either transport. The browser uses [workspace queries](#browser-workspace) for scoped task lists, boards and calendars. [Presentation queries](GO_PRESENTATION.md) remain available for record views. All examples use the `/api/web` prefix.

The read-only fields `completedAt` and `isCrmRoot` show the completion time and whether a task represents a CRM record. A native write entering `completed` records the transaction time. Sending the same status again preserves the original instant. Leaving `completed` clears it. These changes participate in ordinary task history.

## Task description

The factory supplies the [record description](GO_METADATA.md#record-description) on every task. On upgrade, replace plain strings in record writes with a [versioned rich text document](FIELD_VALUES_GO.md#versioned-documents) or a null value. Task repetition copies the document.

The [schema planner](../../mp-backend/internal/core/schema/task_description.go) recognizes the previous protected factory `long_text` binding on Task. It checks all other changes against the ordinary transition rules. Finish any active schema stage before this upgrade. During installation the [migration](../../mp-backend/internal/migrations/factory.go) locks the task table, converts the column to JSONB and validates the documents in batches in the publication transaction. This can delay concurrent task access on large installations. SQL nulls remain null. Each line becomes a literal paragraph, including empty lines, without interpreting formatting or mentions. The conversion includes tasks in trash. An invalid or oversized document aborts the transaction and identifies the task for correction. The old column and publication remain intact.

## Imported task fields

[Whole-system migration](GO_LEGACY_IMPORT.md#whole-system-migration) restores the original completion time and CRM root flag in the native fields. The [factory policy](GO_METADATA.md#factory-protection) also lists six read-only fields for source values. Record and field permissions apply to their values. Reading their history also requires feed access.

| Field | Source value |
| --- | --- |
| `importedWorkflowStatus`, `importedRollUpDueDate` | Historical workflow status and deadline rollup flag |
| `importedLocation`, `importedLocationObject` | Original task workspace and its CRM object key, when present. Access to linked records is checked separately. |
| `importedCompletedAt`, `importedCrmRoot` | Snapshots retained from installations restored before the native fields were introduced |

On those earlier installations, the first publication adding the native fields copies explicit snapshot values into empty columns. The task must still be completed and its history must show no later status change for the completion time to carry over. The root flag alone creates no CRM link and triggers no synchronization. The upgrade keeps the old snapshots and history unchanged. Subsequent publications leave the native values alone, including cleared completion times.

## Visibility and assignments

A list may belong to a folder. `TaskFolder.lists` is the inverse of `TaskList.folder`. These folders organize task lists independently of [menu folders](NAVIGATION.md). Set the list's optional `icon` and `color` using the [catalog icon and color conventions](QUERY_API_GO.md#object-catalog-and-row-actions). A task has one list or none, one optional board, one optional type, an optional assignee and a collection of tags. Set `position` to order tasks or sidebar entries. The workspace orders tasks by position with missing values last, then by UUID. If the caller lacks read access to `position` across the full selection, the server orders by UUID alone. A board selected on the list or type constrains the task's board. Include that board in the same change.

A [task board](../../mp-backend/resources/metadata/definition/objects/TaskBoard.json) supplies constraints such as required resources and a work-in-progress limit. The board relation identifies membership. A task retains a status even without a board. Boards without their own [columns](../../mp-backend/resources/metadata/definition/objects/TaskStage.json) display the four default status groups.

The [column editor](../../mp-frontend/src/workspace/TaskBoardColumns.tsx) operates on one selected board. Adding the first column replaces that board’s default groups. Deleting its last empty column restores them. Each column has a name, a position and a behavior on entry. Ordinary columns keep a task open, while terminal columns complete or cancel it. A board can have any combination of these behaviors, including several columns with the same behavior. The editor uses versioned record writes for edits, deletion and drag ordering. When a position gap is exhausted it repositions the nearest writable neighbors first. These updates can succeed independently, so the editor reloads the actual order even after a failure.

The [board](../../mp-frontend/src/workspace/TaskBoards.tsx), task editor and workflow picker share the complete, [position-ordered list](../../mp-frontend/src/workspace/task-stages.ts) for the selected board. A task’s explicit `stageId` determines its column. Existing tasks without a column appear in the first matching group, treating `in_progress` as open, or under **No column** if there is no match. Displaying them there leaves the underlying records untouched. Quick entry in a named column supplies its ID. Creating a task elsewhere or moving it to another board with custom columns requires a destination column.

The workflow editor offers the board, list, type and destination together. Selecting a board limits the list and type choices to shared entries and entries on that board. The destination picker shows the board’s columns when configured and status choices otherwise. The [single task command](../../mp-backend/internal/postgres/workflow_task_booking.go) reserves a destination board’s required resources for a scheduled active task in the same transaction. On a schedule change, an existing booking retains its allocations and quantities. A partial allocation follows the start of the booking and must still fit. A newly required resource covers the full interval.

When a move changes a dated active task to a type with `personMode=booking` and neither a booking nor automatic board allocations are available, the assigned [workflow task](GO_WORKFLOWS.md#triggers-and-human-work) asks for a person resource and any missing endpoint. The worker retries the original versioned change with this answer. Calendar limits, resource permissions and version checks still apply. The selected resource reserves one unit and leaves the task assignee unchanged. No task change commits while the answer is pending or if the reservation fails.

Tasks use the same [system tag catalog](FIELD_VALUES_GO.md#system-tags) as other records. The quick editor and recurrence worker use ordered keys in `tags`. Integrations reading or writing Task records through `/api/v1` use tag names. The [v1 importer](GO_LEGACY_IMPORT.md#archive-checks) skips previous tag links.

Tasks use the [shared priority catalog](GO_METADATA.md#object-priority) and an `allDay` flag. Both follow the ordinary field access rules. Existing low and urgent keys remain readable as retired options. Repeated tasks keep active priorities and fall back to Normal for a retired choice. A [calendar mapping](GO_PRESENTATION.md#object-and-global-calendars) can use the priority colors and show whole-day events. The flag alone does not move the scheduled instants.

The ordinary ACL applies first. The factory ownership setting includes the task's `assignee` alongside the creator. A private list restricts visibility of the list and its tasks to the list owner, its `members` and human administrators. Assignment in that list requires the owner or a member. The [visibility and assignment checks](../../mp-backend/internal/postgres/task_checks.go) use the explicit `owner` restored from v1, falling back to the creator for native lists. The read-only owner relation on lists and folders keeps the original owner distinct from members and authorship. An inaccessible private list or task supplies no display label through another record. An unseen assignment belongs to the current assignee. Reassignment resets it. Acknowledgment requires the current version and the same assignee.

The read-only collections `subtasks` and `successors` are the inverses of `parentTask` and `predecessors`. Editing the owning relation can change the version of the task on the other end. A plan checks all submitted versions in a single record graph so a change within the plan cannot invalidate a later edit to the same endpoint.

The [task card](../../mp-frontend/src/workspace/CardLayout.tsx) keeps explicit dependency placements and places missing directions in **Task links** on the first content tab. A draft can choose predecessors. A saved task can also link dependent tasks. The [dependency control](../../mp-frontend/src/workspace/TaskDependencyField.tsx) opens accessible tasks by name and excludes the current task and existing members from the picker. Adding or removing a predecessor uses the card’s write queue. To change a successor, the control reads the selected task’s version, field rules and grants, then updates its `predecessors`. Both directions apply a versioned [membership delta](RECORDS.md#atomic-membership-edits) so omitted members remain linked. The server checks scheduling constraints and cycles before committing. The live card receives the updated relations.

## Synchronizing a CRM record and its root task

The [object settings](../../mp-backend/internal/core/metadata/schedule.go) map dates on any ordinary record independently of its calendar view. Use `scheduleStartField` and an optional `scheduleEndField` of the same type. A datetime schedule can bind `scheduleDurationField` in seconds and a boolean `scheduleAllDayField`. The separate `taskDeadlineField` accepts a date or datetime. Each role requires a distinct active field. The booking backlog uses `bookingEnabled` on task-enabled sources.

An object with `tasksEnabled`, a pipeline, a start binding and a deadline binding participates in [root synchronization](../../mp-backend/internal/postgres/task_crm.go). A graph save creates the owning task if missing. Changing metadata alone does not scan existing records. A unique owning context identifies each end, independently of other links. A live source prevents independent archival of its root. Ordinary context links cannot replace that ownership.

The record supplies the title. Dates flow in both directions. Date-only values use UTC midnight and an inclusive source end becomes an exclusive task end. A reverse write that loses a time of day fails. A start plus duration supplies the task end when the source end is unbound or empty. The computed end leaves an empty source cell untouched. If an explicit end disagrees with the duration, the transaction fails.

Success and failure complete and cancel the task respectively. Reopening the record reopens a finished task. A task status change that affects the outcome uses the source pipeline's authorized transition. Missing or ambiguous transitions fail the change. The optional `outcome` text holds the user's result and does not determine the pipeline stage.

The two writes share the record transaction, caller permissions and preview rollback. The second graph cannot recursively mirror the first. A change to synchronized fields requires the corresponding access on both sides. Unrelated edits to an already linked CRM record do not resave the task. This preserves independent access checks and prevents partial updates when a private task or a transition rule blocks the command.

## Browser workspace

[Quick entry](../../mp-frontend/src/workspace/TaskQuickForm.tsx) expands downward on focus in the List tab, in an eligible board column and above related tasks on a saved card. The first edit or a control requiring candidate permissions opens a [private creation draft](RECORDS.md#editing-a-server-side-draft). Priority sits beside the title. The lower row uses the card schedule editor and shortcuts for today, tomorrow and next Monday in the user’s time zone. List and card entry add tags and a popover for further fields. Compact board entry supplies the destination. Enter submits from the title. Escape or leaving the whole control, including its popovers, discards the draft without a confirmation.

The list action **Add subtask** focuses quick entry with the parent title above it. A task card uses its own task as the parent. Both keep the parent and its list fixed, and preselect the board and column when visible and writable. In an ordinary CRM card, quick entry creates a task with a non-owning context link to that card. Saving requires permission to create the task and to attach the context. The card list and its visible count refresh together after a successful save.

Send JSON to `POST /tasks/query`. A response contains `items` in the usual record format, optional `unseen` task IDs for the caller and an optional `nextOffset`. Supply `limit` from 1 to 200 (default 50) and `offset` from zero. The server applies visibility before pagination.

Set `"includeTotal": true` to receive `total`, the exact number of tasks visible to the caller in the requested scope across all pages. The count is independent of `limit` and `offset`, including when the page is empty. A scope with no visible tasks returns zero. Omitting `includeTotal` or setting it to false skips the count and omits `total`.

| Body | Selection |
| --- | --- |
| `{"scope":"all"}` | All visible tasks outside the trash, including completed and cancelled tasks |
| `{"scope":"inbox"}` | Open and in-progress assignments for the caller |
| `{"scope":"mine"}` | All visible tasks assigned to the caller, including completed tasks |
| `{"scope":"today","timeZone":"Europe/Berlin"}` | Tasks scheduled during the local day or due that day |
| `{"scope":"week","weekStart":"monday","timeZone":"Europe/Berlin"}` | Tasks scheduled during the selected seven local days or due in the period |
| `{"scope":"overdue"}` | Unfinished tasks with a past deadline, using the scheduled end if the deadline is absent |
| `{"scope":"digest"}` | Inbox tasks with a deadline at or before the next 24-hour cutoff, including past deadlines |
| `{"scope":"list","id":"<list UUID>"}` | Tasks in the specified list |
| `{"scope":"board","id":"<board UUID>"}` | Tasks assigned to the board |
| `{"scope":"children","id":"<task UUID>"}` | Direct subtasks |
| `{"scope":"crm","object":"Order"}` | Tasks placed in this CRM source or linked to its readable records without an explicit placement |
| `{"scope":"context","object":"Order","id":"<order UUID>"}` | Tasks linked to a readable CRM record |

The [query validator](../../mp-backend/internal/core/tasks/workspace.go) checks the scope and date parameters before the repository reads any tasks. Filtering still requires permission to see the attributes that determine membership, even if the request omits them from `fields`. For example, an overdue selection checks `status`, `deadline` and `end` before counting or paging.

For `today` and `week`, supply an IANA `timeZone` or use the UTC default. A week starts on the current week's Monday by default. Choose `sunday` to start on Sunday or `today` for the next seven days including today. The server computes local midnight boundaries across daylight saving changes. These scopes include a task if its schedule overlaps the window or its deadline falls in the window, regardless of completion. They reject explicit `from` and `to` bounds. Only `week` accepts `weekStart`.

For other scopes supply `from` and `to` together as RFC 3339 instants to select scheduled tasks overlapping that calendar interval. These scopes reject `timeZone` and `weekStart`. The start is inclusive and the end exclusive. A deadline alone does not match this schedule filter. An event with only a start or a zero-duration milestone belongs to the interval containing its start. Select sources from readable `TaskList` records and [catalog objects](QUERY_API_GO.md#object-catalog-and-row-actions) with `tasksEnabled`. Use a `list` or `crm` query per selected source. The server rechecks the list or CRM permissions on every page. The CRM object must allow manual relation targeting and read access. An explicit imported placement takes precedence over links to other records.

Pass `boardId` to any scope other than `board` to restrict the result to one readable board, or use `"none"` for tasks without a board. Request just the logical field names needed in `fields`, for example `["name","board","status","assignee"]`. Include `assignee` to receive unseen assignments. Omit `fields` for the full readable task projection. An empty array omits local values but keeps identities and versions.

Use the optional `relatedFields` array for [related display fields](QUERY_API_GO.md#related-display-fields). For example, `["list.name"]` requests the list title in each row’s `relatedValues`. The [repository](../../mp-backend/internal/postgres/task_workspace.go) applies task scope, board and date restrictions before counting and paging. It then uses the record page reader to check permissions on each link and target and enforce the page byte limit. Tasks retain their position order when the caller can read that field across the selection, with ID as the tie-breaker. Follow `nextOffset` even if the server returned fewer tasks than requested.

Send `{"id":"<task UUID>","version":2}` to `POST /tasks/seen`. To attach the task to an ordinary CRM record, send `{"id":"<task UUID>","version":2,"object":"Order","recordId":"<order UUID>","remove":false}` to `POST /tasks/context`. Set `remove` to true to detach an ordinary link. Detaching the owning CRM link of a root task returns 403. Successful commands are idempotent and return 204. A context requires permission to relate both ends and update the task. Linking uses existing record identities. A custom field cannot target a factory task through the metadata manager.

### CRM links and task templates

The [task card](../../mp-frontend/src/workspace/CardLayout.tsx) shares one request between the CRM links widget and layout selection. Send `{"id":"<task UUID>","offset":0}` to `POST /tasks/contexts`. The [repository](../../mp-backend/internal/postgres/task_contexts.go) requires a readable task and applies the active record and row permissions to every linked object before pagination. Each of up to 50 `items` contains `object`, `id` and a permitted `title` when available. Follow `nextOffset` while present. The optional `canAttach` flag indicates permission on the task. Each link has its own optional `removable` flag. The write command rechecks both ends.

The first page can return `templates.compact` and `templates.detail`. Each names an independently versioned [card layout](LAYOUTS.md). A readable list takes priority. Without a list, an explicit imported CRM or inbox location takes precedence over links. For a task without an explicit location, one page of links to a single object type selects its CRM template. No visible links selects the inbox. Multiple types or a continuation leave the common layout in place. The server checks list access again on layout reads. A withheld or removed template returns 404 and the renderer loads the common card. Creation uses the ordinary creation layout.

The [adapter](../../mp-backend/internal/core/transfer/layouts.go) applies v1 field scopes to actual placements before storing each distinct variant. Fields scoped to a list stay out of the common card. The [layout keys](../../mp-backend/internal/core/tasks/layouts.go) encode inbox, list or CRM scope separately so the shared document never contains an inventory of private lists. The adapter reserves three of the 100 task layout slots for ordinary cards and creation. Excess templates and unsupported board-specific conditions produce import warnings.

## Preview and commit

To move a branch, distribute work or resolve a scheduling conflict, submit the affected task IDs, current versions and edited attributes together to `POST /tasks/preview`. The maximum is 200 distinct tasks. Each task passes the ordinary write checks. The server checks the resulting schedule, hierarchy, capacity and reservations in one transaction. Preview returns the proposed rows in command order and rolls back. Keep the original versions until a successful commit.

```json
{
  "changes": [
    {"id":"f289157c-7c50-4aeb-8e61-d1894a33a676","version":2,"values":{"end":"2027-03-03T11:00:00Z"}},
    {"id":"f289157c-7c50-4aeb-8e61-d1894a33a677","version":1,"values":{"start":"2027-03-03T11:00:00Z","position":20}}
  ]
}
```

Send the approved proposal to `POST /tasks/apply` with an `Idempotency-Key`. A stale version or a rejected change rolls back the full proposal. Refresh the affected records on a conflict. For a branch transfer include every descendant whose list changes. To resolve a dependency conflict, adjust the predecessor or successor dates the user can edit, then preview again. The server never changes another record's dates implicitly.

The [task editor](../../mp-frontend/src/workspace/TaskEditor.tsx), [task list](../../mp-frontend/src/workspace/Tasks.tsx) and [Gantt](../../mp-frontend/src/workspace/TaskGantt.tsx) use the same [review](../../mp-frontend/src/workspace/TaskPlanReview.tsx). The list and timeline share a [preview and commit handler](../../mp-frontend/src/workspace/task-plan.tsx). It shows the server projection, retains the original command and reuses its key if a response is lost. Cancel leaves the displayed rows in their original order. A successful commit reloads the authorized projection. A version conflict requires a refresh and a new preview. Dragging a booked task cannot replace its allocations. Use [reservation commands](GO_RESOURCES.md#task-consistency) for that operation.

The list and timeline [check the current grants and field rules](../../mp-frontend/src/workspace/task-model.ts) on drop and during review. All affected tasks require update permission. Changing a parent or predecessors also requires `relate`. Changing an assignee requires `assign` or `relate`. If a refreshed projection no longer permits a change, the review offers a refresh and withholds confirmation. The server rechecks permissions on every write.

### Moving tasks in a list

The [record list](../../mp-frontend/src/ui/records/RecordList.tsx) reports the destination siblings, insertion index and parent for both pointer and keyboard drops. In a flat list, moving a row only changes its position. In a hierarchy it can also change the parent within the same task list. Changing the parent requires permission to update the link and a readable current endpoint. An unloaded parent cannot be treated as an empty link. Use the branch editor for a move between lists.

The [ordering adapter](../../mp-frontend/src/workspace/task-order.ts) uses the positions returned by the workspace query. Unassigned positions sort last. A gap allows a single write. For tied or consecutive positions it finds the smallest window of editable siblings with enough space for distinct integers. This limits unrelated version changes compared with renumbering an entire list. Each affected row needs current update rights and a matching version. If a move needs space beyond the loaded page, load more tasks before trying again. A move that would exceed the command limit cannot be split. Ordering belongs to the task, so other views ordered by position reflect the same change.

The same [invariants](../../mp-backend/internal/postgres/task_checks.go) apply to generic record commands, imports, workflows, deletion and restoration. Only the final state is checked across a coordinated plan.

The transaction selects checks from the [pending journal](GO_HISTORY.md#commit-boundary). A normal update contributes changed scalar attributes and relation endpoints. Preview uses the addressed fields before the journal has removed unchanged values. Creation, deletion and restoration select every applicable check. Purging an inactive record does not change the active schedule.

Each check starts from its own task IDs and follows the relevant indexed links. For example, changing an end time also checks direct successors and children. Updating a title alone needs no scheduling or reservation query. When adding an invariant, include changes on both sides of each relation it reads.

Parent and predecessor edits and lifecycle changes trigger a single scheduling graph check. A parent depends on its children for its finish, and a successor depends on its predecessors. The recursive query starts at affected edges and walks both sets of inputs through separate indexed lookups. It visits each origin and reachable task pair once. A child can also be its parent's explicit predecessor. Making that child depend on its parent would create a cycle even when both tasks have no dates.

PostgreSQL batches these checks in the writing transaction. A WIP check locks the affected boards with limits in UUID order. Tasks leaving a board can only free capacity. [Serializable isolation and retries](TRANSACTIONS.md#conflicts-and-retries) protect concurrent graph decisions, including changes to different records that would jointly form a cycle. The timer worker locks the matching schedule revision and reservations retain their [resource locks](GO_RESOURCES.md#authorization-and-concurrency). The terminal history append still orders commits.

| Issue code | Condition |
| --- | --- |
| `task_schedule` | Start, end and deadline must be ordered. A supplied `duration` equals elapsed seconds from start to end. Only a milestone has equal start and end. |
| `task_cycle` | The combined graph of child-to-parent and predecessor-to-successor edges must be acyclic. |
| `task_parent` | Parent and child share a list. A child's scheduled interval and deadline must respect the parent's available bounds. Finish or cancel children before closing their parent. |
| `task_dependency` | A successor starts no earlier than the predecessor's end. Starting work or completing requires all predecessors to be completed or cancelled. A conflict can involve a private task. |
| `task_destination` | The selected list, board and type must be active and compatible. |
| `task_assignment` | The assignee must be eligible for a private list. |
| `task_outcome` | A board or type with `requireOutcome` requires nonblank `outcome` on completion. |
| `task_wip` | The board's `wipLimit` counts tasks whose `status` is `in_progress`. Other states are `open`, `completed` and `cancelled`. |
| `task_recurrence` | A repeat rule requires a supported unit, time zone and compatible weekday options. |

## Recurrence and reminders

The schedule anchor is `start`, falling back to `deadline` and then `end`. A reminder or repeat requires an anchor. Use `repeat` of `day`, `week`, `month` or `year`, `repeatEvery` from 1 to 365, and an IANA `repeatZone`. Optionally supply an inclusive `repeatUntil` instant. Weekly rules can specify `repeatWeekdays` using `mon` through `sun`. A monthly rule can pair one weekday with `repeatNth` from 1 to 5 or −1 for the last occurrence. Missing fifth occurrences skip that month.

[Calendar arithmetic](../../mp-backend/internal/core/tasks/repeat.go) retains the original local day and wall clock. A short month clamps the day to its last day. A series starting on January 31 returns to March 31 after February. Overlaps use the earlier instant. Gaps advance by the size of the offset change. The remaining timestamps shift by the same elapsed interval. With `afterCompletion` the next occurrence is calculated from completion and waits until the task has actually completed.

The [timer worker](../../mp-backend/internal/postgres/task_jobs.go) records the series, ordinal, revision, anchor and next due instant alongside the task. Queue admission commits with the record. A stale ticket is a no-op. The successor, its next ticket and the previous job's completion commit together. The successor starts open and retains the scheduling template, tags and active CRM contexts. The worker rechecks the scheduling actor’s current permissions. A hidden value or an inaccessible context must never silently disappear from the successor. A failed check rolls back creation. Previous outcomes and predecessor links do not carry over.

The worker copies only active system tags in their selected order. It skips deleted and inactive options because the successor is a new assignment. The original task retains its stored keys. If the actor loses read access, the worker verifies that the stored collection is empty before omitting it. Normal creation checks still apply to the successor, including write permissions.

For a positive interval on a board with [required resources](GO_RESOURCES.md#task-consistency), the worker checks the whole shifted interval and books every required resource in the same transaction. It retains the required quantities, the booking name and a performer if that person is a required resource. Optional allocations do not repeat. If a completed task has released its booking, each required resource gets one unit and the readable board name labels the booking. This keeps private task titles out of shared calendars.

Insufficient capacity, a resource WIP limit or closed working hours put the new task in the planning backlog. It has no start, end, duration or booking. An existing deadline shifts normally and can anchor the series. Without a deadline the successor retains its repeat rule and series anchor, with timers paused until a date is assigned. New series still need an explicit anchor. A permissions failure or invalid reservation rolls back the job. A competing write can force the transaction to repeat the availability decision.

An assignment can generate `task_assignment` in the recipient's [inbox](GO_COLLABORATION.md). Set `reminderMinutes` for a `task_reminder` that many minutes before the anchor. An active assignment with a deadline schedules a `task_digest` at 08:00 UTC on the due date. A recipient gets at most one digest signal per UTC day. Open the digest query to resolve the current list. Delivery and inbox reads recheck visibility. [Task workflow events](GO_WORKFLOWS.md#triggers-and-human-work) use the same journal as ordinary record changes.
