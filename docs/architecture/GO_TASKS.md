# Tasks in Go

[Task](../../mp-backend/resources/metadata/definition/objects/Task.json), TaskList, TaskFolder, TaskBoard, TaskType and TaskTag are factory objects. Use the ordinary [record API](RECORDS.md#go-record-api) for cards, lists, metadata, comments, files, history and versioned writes on either transport. Use [presentation queries](GO_PRESENTATION.md) for the board and calendar. The browser has additional workspace and planning operations below. All examples use the `/api/web` prefix.

[Whole-system migration](GO_LEGACY_IMPORT.md#whole-system-migration) retains source-only state in hidden, read-only Task fields. These include the source completion time, root flag, workflow state, deadline rollup flag and original workspace placement. They describe the task at transfer time. Scheduling and list membership use the current typed fields and edges. Native edits never refresh historical fields.

## Visibility and assignments

A list may belong to a folder. `TaskFolder.lists` is the inverse of `TaskList.folder`. These folders organize task lists independently of [menu folders](NAVIGATION.md). A task has one list or none, one optional board, one optional type, an optional assignee and a collection of tags. Set `position` to order tasks or sidebar entries. Equal positions sort by UUID in the workspace. A board selected on the list or type constrains the task's board. Include that board in the same change.

Tasks can store an optional `priority` (low, normal, high or urgent) and an `allDay` flag. They are ordinary fields subject to the same visibility and edit rules as other task fields. Repeated tasks inherit them. A [calendar mapping](GO_PRESENTATION.md#object-and-global-calendars) can use the priority colors and show whole-day events. The flag alone does not move the scheduled instants.

The ordinary ACL applies first. The factory ownership setting includes the task's `assignee` alongside the creator. A private list restricts visibility of the list and its tasks to the list owner, its `members` and human administrators. Assignment in that list requires the owner or a member. The [visibility and assignment checks](../../mp-backend/internal/postgres/task_checks.go) use the explicit `owner` restored from v1, falling back to the creator for native lists. The read-only owner relation on lists and folders keeps the original owner distinct from members and authorship. An inaccessible private list or task supplies no display label through another record. An unseen assignment belongs to the current assignee. Reassignment resets it. Acknowledgment requires the current version and the same assignee.

## Browser workspace

Send JSON to `POST /tasks/query`. A response contains `items` in the usual record format, optional `unseen` task IDs for the caller and an optional `nextOffset`. Supply `limit` from 1 to 200 (default 50) and `offset` from zero. The server applies visibility before pagination.

Set `"includeTotal": true` to receive `total`, the exact number of tasks visible to the caller in the requested scope across all pages. The count is independent of `limit` and `offset`, including when the page is empty. A scope with no visible tasks returns zero. Omitting `includeTotal` or setting it to false skips the count and omits `total`.

| Body | Selection |
| --- | --- |
| `{"scope":"all"}` | Active visible tasks |
| `{"scope":"inbox"}` | Open and in-progress assignments for the caller |
| `{"scope":"digest"}` | Inbox tasks due within 24 hours or overdue |
| `{"scope":"list","id":"<list UUID>"}` | Tasks in the specified list |
| `{"scope":"board","id":"<board UUID>"}` | Tasks assigned to the board |
| `{"scope":"children","id":"<task UUID>"}` | Direct subtasks |
| `{"scope":"context","object":"Order","id":"<order UUID>"}` | Task roots linked to a readable CRM record |

Send `{"id":"<task UUID>","version":2}` to `POST /tasks/seen`. To attach the task to an ordinary CRM record, send `{"id":"<task UUID>","version":2,"object":"Order","recordId":"<order UUID>","remove":false}` to `POST /tasks/context`. Set `remove` to true to detach. These commands are idempotent and return 204. A context requires permission to relate both ends and update the task. Linking uses existing record identities. A custom field cannot target a factory task through the metadata manager.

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

For a positive interval on a board with [required resources](GO_RESOURCES.md#task-consistency), the worker checks the whole shifted interval and books every required resource in the same transaction. It retains the required quantities, the booking name and a performer if that person is a required resource. Optional allocations do not repeat. If a completed task has released its booking, each required resource gets one unit and the readable board name labels the booking. This keeps private task titles out of shared calendars.

Insufficient capacity, a resource WIP limit or closed working hours put the new task in the planning backlog. It has no start, end, duration or booking. An existing deadline shifts normally and can anchor the series. Without a deadline the successor retains its repeat rule and series anchor, with timers paused until a date is assigned. New series still need an explicit anchor. A permissions failure or invalid reservation rolls back the job. A competing write can force the transaction to repeat the availability decision.

An assignment can generate `task_assignment` in the recipient's [inbox](GO_COLLABORATION.md). Set `reminderMinutes` for a `task_reminder` that many minutes before the anchor. An active assignment with a deadline schedules a `task_digest` at 08:00 UTC on the due date. A recipient gets at most one digest signal per UTC day. Open the digest query to resolve the current list. Delivery and inbox reads recheck visibility. [Task workflow events](GO_WORKFLOWS.md#triggers-and-human-work) use the same journal as ordinary record changes.
