# Tasks in Go

[Task](../../mp-backend/resources/metadata/definition/objects/Task.json), TaskList, TaskFolder, TaskBoard, TaskType and TaskTag are factory objects. Use the ordinary [record API](RECORDS.md#go-record-api) for cards, lists, metadata, comments, files, history and versioned writes on either transport. Use [presentation queries](GO_PRESENTATION.md) for the board and calendar. The browser has additional workspace and planning operations below. All examples use the `/api/web` prefix.

## Visibility and assignments

A list may belong to a folder. A task has one list or none, one optional board, one optional type, an optional assignee and a collection of tags. Set `position` to order tasks or sidebar entries. Equal positions sort by UUID in the workspace. A board selected on the list or type constrains the task's board. Include that board in the same change.

The ordinary ACL applies first. The factory ownership setting includes the task's `assignee` alongside the creator. A private list restricts visibility of the list and its tasks to the list creator, its `members` and human administrators. Assignment in that list requires the creator or a member. An inaccessible private list or task supplies no display label through another record. An unseen assignment belongs to the current assignee. Reassignment resets it. Acknowledgment requires the current version and the same assignee.

## Browser workspace

Send JSON to `POST /tasks/query`. A response contains `items` in the usual record format, optional `unseen` task IDs for the caller and an optional `nextOffset`. Supply `limit` from 1 to 200 (default 50) and `offset` from zero. The server applies visibility before pagination.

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

The same [invariants](../../mp-backend/internal/postgres/task_checks.go) apply to generic record commands, imports, workflows, deletion and restoration. Only the final state is checked across a coordinated plan.

| Issue code | Condition |
| --- | --- |
| `task_schedule` | Start, end and deadline must be ordered. A supplied `duration` equals elapsed seconds from start to end. Only a milestone has equal start and end. |
| `task_cycle` | Parent chains and finish-to-start predecessor chains must be acyclic. |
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

An assignment can generate `task_assignment` in the recipient's [inbox](GO_COLLABORATION.md). Set `reminderMinutes` for a `task_reminder` that many minutes before the anchor. An active assignment with a deadline schedules a `task_digest` at 08:00 UTC on the due date. A recipient gets at most one digest signal per UTC day. Open the digest query to resolve the current list. Delivery and inbox reads recheck visibility. [Task workflow events](GO_WORKFLOWS.md#triggers-and-human-work) use the same journal as ordinary record changes.
