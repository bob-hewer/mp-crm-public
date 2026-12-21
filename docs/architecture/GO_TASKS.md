# Tasks in Go

[Task](../../mp-backend/resources/metadata/definition/objects/Task.json), TaskList, TaskFolder, TaskBoard and TaskType are [service-only factory objects](GO_METADATA.md#factory-protection). Use the ordinary [record API](RECORDS.md#go-record-api) for cards, lists, metadata, comments, files, history and versioned writes on either transport. The browser uses [workspace queries](#browser-workspace) for scoped task lists, boards and calendars. [Presentation queries](GO_PRESENTATION.md) remain available for record views. All examples use the `/api/web` prefix.

The read-only fields `completedAt` and `isCrmRoot` show the completion time and whether a task represents a CRM record. A native write entering `completed` records the transaction time. Sending the same status again preserves the original instant. Leaving `completed` clears it. These changes participate in ordinary task history.

## Task description

The factory supplies the [record description](GO_METADATA.md#record-description) on every task. On upgrade, replace plain strings in record writes with a [versioned rich text document](FIELD_VALUES_GO.md#versioned-documents) or a null value. Task repetition copies the document.

The separate [`checklist` field](FIELD_VALUES_GO.md#factory-types) stores ordered items with their own checked states. Checking an item leaves the task status and subtask hierarchy unchanged. Files and discussion attachments follow the [task's own file tree](GO_ATTACHMENTS.md#root-and-field-folders).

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

`TaskList.folder` and its inverse `TaskFolder.lists` store the shared structure. Existing personal placements remain readable to owners as defaults for their [personal menu](NAVIGATION.md#task-lists-and-folders). Personal menu edits leave the record graph intact.

The [folder policy](../../mp-backend/internal/postgres/task_folders.go) checks current read grants on the list and its folder field before paging or counting folders. Inverse relations, predicates and history also omit inaccessible placements. An empty shared folder is visible to any reader allowed by its own row and field grants. The server checks for the absence of any stored list link independently of the reader’s projection. Moving the last list out therefore reveals the empty folder, while revoking access to the last visible list hides a folder that still has links. Folder access grants no rights on lists or tasks.

Set the list's optional `icon` and `color` using the [catalog icon and color conventions](QUERY_API_GO.md#object-catalog-and-row-actions). A task has one list or none, one optional board, one optional type, an optional assignee and a collection of tags. Set `position` to order tasks or sidebar entries. The workspace orders tasks by position with missing values last, then by UUID. If the caller lacks read access to `position` across the full selection, the server orders by UUID alone. An assigned board must be compatible with the list and type. Each list also accepts [tasks without a board](#list-boards-and-backlog).

A [task board](../../mp-backend/resources/metadata/definition/objects/TaskBoard.json) supplies constraints such as [allowed resources and booking mode](GO_RESOURCES.md#task-consistency) and a work-in-progress limit. The board relation identifies membership. A task retains a status even without a board. Boards without their own [columns](../../mp-backend/resources/metadata/definition/objects/TaskStage.json) display the four default status groups.

The [column editor](../../mp-frontend/src/workspace/TaskBoardColumns.tsx) operates on one selected board. Adding the first column replaces that board’s default groups. Deleting its last empty column restores them. Each column has a name, a position and a behavior on entry. Ordinary columns keep a task open, while terminal columns complete or cancel it. A board can have any combination of these behaviors, including several columns with the same behavior. The editor uses versioned record writes for edits, deletion and drag ordering. When a position gap is exhausted it repositions the nearest writable neighbors first. These updates can succeed independently, so the editor reloads the actual order even after a failure.

The [board](../../mp-frontend/src/workspace/TaskBoards.tsx), task editor and workflow picker share the complete, [position-ordered list](../../mp-frontend/src/workspace/task-stages.ts) for the selected board. A task’s explicit `stageId` determines its column. Existing tasks without a column appear in the first matching group, treating `in_progress` as open, or under **No column** if there is no match. Displaying them there leaves the underlying records untouched. Quick entry and [full card creation](RECORD_CARDS.md#panel-and-navigation) share the same initial values, including the list, board and named column. The backlog explicitly clears the board. In a CRM source the user selects a record of the source object. Its reference accompanies candidate queries and the final `taskContext` command. The server rechecks access and creates the task under that record. The unsaved choice stays in the current editor and must be selected again after a reload. When a task enters a list or CRM board without an explicit destination, the server selects the first column with a matching outcome. If no column matches, the user must choose one. Standalone boards with custom columns still require an explicit destination.

The workflow editor offers the board, list, type and destination together. The server checks the destination list and task type against the board, including its list owner. The destination picker shows the board’s columns when configured and status choices otherwise. The [single task command](../../mp-backend/internal/postgres/workflow_task_booking.go) reserves all resources on an automatic destination board for a scheduled active task in the same transaction. On a schedule change, an existing booking retains its allocations and quantities. A partial allocation follows the start of the booking and must still fit. A newly required resource covers the full interval.

When a move changes a dated active task to a type with `personMode=booking` and the board offers a person resource without an existing booking or automatic allocations, the assigned [workflow task](GO_WORKFLOWS.md#triggers-and-human-work) asks for a person resource and any missing endpoint. The worker retries the original versioned change with this answer. Calendar limits, resource permissions and version checks still apply. The selected resource reserves one unit and leaves the task assignee unchanged. No task change commits while the answer is pending or if the reservation fails.

Tasks use the same [system tag catalog](FIELD_VALUES_GO.md#system-tags) as other records. The quick editor and recurrence worker use ordered keys in `tags`. Integrations reading or writing Task records through `/api/v1` use tag names. The [v1 importer](GO_LEGACY_IMPORT.md#archive-checks) skips previous tag links.

Tasks use the [shared priority catalog](GO_METADATA.md#object-priority) and an `allDay` flag. Both follow the ordinary field access rules. Existing low and urgent keys remain readable as retired options. Repeated tasks keep active priorities and fall back to Normal for a retired choice. A [calendar mapping](GO_PRESENTATION.md#object-and-global-calendars) can use the priority colors and show whole-day events. The flag alone does not move the scheduled instants.

The [ordinary ACL](ACL.md#go-record-api) applies first. The [visibility and assignment checks](../../mp-backend/internal/postgres/task_checks.go) apply the same list restriction to the list, its tasks, its boards and their columns, including for administrators and API Users. The immutable `owner` relation preserves the original owner restored from v1. Native lists use the creator when `owner` is absent. An API User can own a list. The administrator who issued its key must be invited separately.

The [task menu](../../mp-frontend/src/workspace/TaskListMenu.tsx) uses versioned row actions for each list. The [list settings dialog](NAVIGATION.md#task-lists-and-folders) edits the `members` relation to User and, for personal lists, the optional `sharingEnabled` flag. The list category stays in `private`.

| Category | Sharing | Empty selection | Selected users |
| --- | --- | --- | --- |
| Personal (`private=true`) | Off | Owner | Owner only, selection retained |
| Personal | On | Owner | Owner and selected users |
| Shared (other values of `private`) | Always on | Everyone with access to Tasks and the relevant records | Selected users only |

The [factory definition](../../mp-backend/resources/metadata/definition/objects/TaskList.json) adds a nullable column without rewriting lists or task data. For personal lists with no explicit flag, the dialog shows sharing as enabled exactly when invitations exist. This preserves existing memberships and clients that only write `members`. The first explicit edit persists the switch even if the last invitee is removed. Shared lists ignore this flag. Review stored selections before upgrading because existing selections now restrict shared lists too.

Tasks access includes creating and organizing the user's own personal lists without a [shared list management grant](ACL.md#role-templates-creation-and-migration). When the role supplies no grant for a list operation, the [permission resolver](../../mp-backend/internal/core/metadata/record_access.go) can supply it on the owner's personal list for built-in menu fields only. Existing grants retain their scope and field restrictions. The [stored](../../mp-backend/internal/postgres/records_permissions.go) and [proposed](../../mp-backend/internal/postgres/records_proposed_scope.go) row checks use the private category and immutable owner. This rule cannot promote a personal list to shared, claim a shared list, edit a guest list or change a board binding. The [object catalog](QUERY_API_GO.md#object-catalog-and-row-actions) distinguishes personal creation from shared creation.

A personal invitation is read-only on the list. The record projection and query predicates withhold its membership, sharing switch, owner’s folder and position. Task operations retain their own grants. A versioned `PATCH` replacing only `members` on a shared list may exclude the editor. The [record graph](../../mp-backend/internal/postgres/records_graph.go) checks read, update and relation permissions against the locked list before applying that replacement. Successful self-removal returns only the submitted ID, the new version and an empty `values` object. Compound changes, stale versions and unauthorized requests cannot use this exception.

The [row filter](../../mp-backend/internal/postgres/records_permissions.go) applies before pagination and counting, including in Trash. A hidden record supplies neither an identifier nor a label through another record. Removing a member revokes access on the next request, including requests for an open draft or discussion. Before upgrading, ask list owners to invite any administrators who need continued access. The upgrade preserves existing membership and ownership.

[CRM task visibility](../../mp-backend/internal/postgres/task_crm_access.go) follows stored ownership links and imported CRM placements through every descendant, even if the reader cannot see the parent field. A reader needs access to Tasks and the task row, CRM and the source object, and the owning record when present. Direct and group roles combine under the [ordinary permission rules](ACL.md). The server excludes inaccessible branches before reading rows, hydrating links or counting results, including search, notifications, the calendar and the record API. Ordinary [CRM references](#crm-links-and-task-templates) grant no ownership and are filtered separately.

The factory ownership setting includes the task's `assignee` alongside the creator. The [picker](../../mp-backend/internal/postgres/task_assignee_candidates.go) checks the proposed list, CRM placement and task ownership before paging. With a custom owner field, assigning the task need not grant read access. Invitees to a personal list can choose themselves or the owner without revealing other invitees. For quick entry in a CRM workspace, choose a record before selecting an assignee. The [write check](../../mp-backend/internal/postgres/task_assignment.go) uses each assignee's own permissions on the final graph. A parent change checks all descendants, including unchanged assignments outside the caller's selection. An ineligible assignment rejects the entire command with `task_assignment` and identifies no hidden task. Historical imports validate the stored graph before account grants are restored.

[Access revocation](../../mp-backend/internal/postgres/task_access_loss.go) rechecks the assignee's effective read access in the transaction that changes it. Catalog publication checks assignees of affected roles against the candidate permissions under the publication lock. A cold publisher without a matching prior model checks all active assignments. Membership changes include inverse links, archived groups and archived roles. Ownership changes on a CRM record also check the assigned descendants of its roots. Losing the final grant clears the assignee and [releases the synchronized performer](GO_RESOURCES.md#synchronizing-the-task-assignee), if any. The task version and change journal advance together so subscribers, reminders and calculations observe the same change. Open tasks with a readable empty assignment appear in [Unassigned](#browser-workspace).

A list editor resolves exclusions in the [list settings dialog](../../mp-frontend/src/workspace/TaskListSettings.tsx). Send the proposed access settings with the list version to `PATCH /records/TaskList/{id}`. A change that would exclude active assignees returns HTTP 400 with the issue `task_list_assignments`. Its `params` include a `count` and an opaque `revision` covering the affected task IDs and versions. The server rolls back this attempt. If the editor cannot read an affected task, its list or its assignee field, the operation fails without disclosing the count.

To confirm, repeat the same patch with a new idempotency key and a top-level `assignmentResolution` containing that `revision` and an explicit `assigneeId`. Use a user UUID to reassign or JSON `null` to clear. The [list writer](../../mp-backend/internal/postgres/task_list_assignments.go) rechecks the set and uses ordinary task batch permissions and validation for every change. A different nonempty set or task version requires a new confirmation, even at the same count. A stale list version or an obsolete confirmation for an empty set gives a conflict. The list, task changes and notifications commit together. Other commands that would leave invalid assignments fail atomically.

For a replacement that needs [booking confirmation](GO_RESOURCES.md#synchronizing-the-task-assignee), add a nonempty `rebookings` map to `assignmentResolution`. Each key is the task UUID from a `task_rebook` issue and each value has the same shape as a task's `rebook`. Retry the full list patch with a new key after each choice, retaining earlier choices. The server rechecks all of them in the same transaction. Omit the map when clearing assignments. The list dialog holds the revision from the first edit across live refreshes. A conflict keeps the draft for review and an explicit retry sends just the edited fields.

An unseen assignment belongs to the current assignee. Reassignment resets it. Acknowledgment requires the current version and the same assignee.

## Task relationships

The hierarchy uses `parentTask` and its read-only inverse `subtasks`. Dependencies and ordinary associations use separate collections, each of which can hold multiple tasks.

| Field on task A | Meaning of a linked task B | Stored relationship |
| --- | --- | --- |
| `predecessors` | B blocks A | A lists B as a predecessor |
| `successors` | B waits for A | B lists A as a predecessor |
| `relatedTasks` | A and B are associated | Both tasks list each other |

The [graph writer](../../mp-backend/internal/postgres/records_graph.go) plans both rows of a symmetric association together. Each direction uses the ordinary collection reader, permissions, history and live updates. Consistent edits from both ends coalesce. A self-link or conflicting edits fail the operation. Ordinary associations have no effect on dates, completion or cycle detection. A [merge](RECORDS.md#ownership-and-integrity) removes an association between the two merging tasks and retains each shared peer once.

On saved tasks the browser can edit all three collections with [membership deltas](RECORDS.md#atomic-membership-edits). Whole-record writes and drafts keep `successors` read-only. The [candidate query](../../mp-backend/internal/postgres/candidates.go) excludes the task itself and checks access to the field that would be changed on the selected task. Editing a relation can change both tasks' versions. A plan checks all submitted versions in a single record graph so one edit cannot invalidate a later edit to the same endpoint.

The [task card layout](LAYOUTS.md) places the three collections in a tiled section by default. The ordinary [relation input](../../mp-frontend/src/workspace/RecordRelation.tsx) offers authorized candidates and opens the selected record. Renaming, hiding or moving a placement uses the same shared layout as any other relation.

## Synchronizing a CRM record and its root task

The [Calendar switch](GO_METADATA.md#calendar-switch) supplies schedule components on ordinary records. The [binding validator](../../mp-backend/internal/core/metadata/schedule.go) also accepts older partial schedules. Start and end share a type. A datetime interval can have an integer or duration in seconds and a boolean all-day flag. The independent deadline accepts a date or datetime. Each active role requires a distinct field. The [booking backlog](GO_RESOURCES.md#browser-operations) uses `bookingEnabled` for explicit source filters.

The [schedule projection](GO_METADATA.md#components-of-a-displayed-field) drives both the [card header](RECORD_CARDS.md) and [display selections](RECORD_VIEWS.md#displaying-schedules). A task gets the group from factory metadata. Ordinary records get it from their own bindings, even with task synchronization disabled.

Setting `tasksEnabled` activates [root synchronization](../../mp-backend/internal/postgres/task_crm.go) even without a pipeline or date mappings. A changed CRM record creates its root task on save. Enabling the setting leaves existing records untouched until their next change or the first [quick entry](#browser-workspace) on that record. A unique ownership link in `task_contexts` identifies the pair. Other linked tasks and the `isCrmRoot` display flag cannot establish ownership. [Archiving and restoring](RECORDS.md#cascade-preview-and-restoration) the source includes the owning task and its active descendants.

The source title maps to the root's `name`, with the object key as the fallback for an empty title. The configured title, enabled priority field and each mapped date or duration stay synchronized in both directions. For example, a source with only a deadline binding shares its deadline while the task keeps its own start and end. Date-only schedules set `allDay`. Dates use UTC midnight and an inclusive source end becomes an exclusive task end. A reverse write that loses a time of day or clears the all-day flag on a date-only schedule fails. A start plus duration supplies the task end when the source end is unbound or empty. The computed end leaves an empty source cell untouched. An explicit end that disagrees with the duration fails the transaction.

With a source pipeline, success completes the root and failure cancels it. Reopening the record reopens a finished task. A change between active stages preserves work in progress. Completing, cancelling or reopening the root requires exactly one authorized transition to the corresponding result or a reopen transition. Missing or ambiguous transitions fail the change. Without a pipeline, the task keeps its own status. The optional `outcome` text holds the user's result and does not determine the pipeline stage.

If the caller can update the source stage but has no available reopen transition, the server returns `task_pipeline_reopen` on `Task.status`. The checkbox restores its previous state and reports that the pipeline has no available transition. The message is the same for absent and role-restricted transitions to keep private rules hidden.

The two writes share the record transaction, caller permissions and preview rollback. The second graph cannot recursively mirror the first. Submitting both ends of a synchronized edit in one graph fails with a conflict. A change to shared fields requires the corresponding access on both sides. A hidden value cannot erase its counterpart. Unrelated edits to an already linked CRM record do not resave the task. A legacy root whose source is in the trash cannot write through to that source.

## Custom task fields

The [field manager](../../mp-frontend/src/workspace/TaskFieldScope.tsx) stores an optional `settings.taskFieldScopes` map on the Task object. An absent key or `all` makes the field available everywhere. A list selection stores `list:<UUID>`, `inbox` or `crm:<object key>`. A board selection stores `board:<UUID>`. The [compiler](../../mp-backend/internal/core/metadata/task_fields.go) accepts active custom fields only. An unconditional or conditional requirement needs global availability so the reader can supply the value before saving.

[Publication](../../mp-backend/internal/postgres/task_field_scopes.go) checks changed assignments against live lists, boards and CRM objects with tasks enabled. Removing a target later leaves the field and data intact. Reassigning it does not rewrite task versions. The authorized browser schema omits inaccessible fields and masks unreadable destinations as `hidden`. These settings narrow presentation after permission checks. Record permissions still govern reads and writes through the API.

The [display projection](../../mp-frontend/src/workspace/task-fields.ts) combines the current list and board with global fields. A task in **Без доски** has no board-specific fields. The card retains the full permitted layout while editing its visible subset so saving on one board preserves placements for other boards. The [workspace](../../mp-frontend/src/workspace/Tasks.tsx) keeps personal field choices in `recordViews.Task` by list, CRM source, inbox or board. A list's aggregate board view has its own choices. New selections inherit the corresponding general list or board preferences until customized.

## Browser workspace

[Inbox](../../mp-backend/internal/postgres/task_workspace.go) selects ordinary tasks with a readable, empty list. It excludes [CRM ownership trees](../../mp-backend/internal/postgres/task_crm_access.go), including imported placements and descendants behind a hidden parent link. Attaching an ordinary reference to a CRM record leaves the task in Inbox. Assignment and status changes preserve membership while the task remains readable. Moving a task to a personal or shared list removes it from Inbox. Clearing its list brings it back. The same selection applies before list pagination, board grouping and counting.

Quick entry in Inbox leaves the assignee unset unless the user selects one or creates the task in a person's column. **My tasks** still preselects the caller.

The Inbox list displays [workflow assignments](GO_WORKFLOWS.md#workflow-assignments) alongside ordinary tasks. The [assignment card](../../mp-frontend/src/workspace/WorkflowAssignments.tsx) at `/crm/tasks/inbox/{runId}` requests the current question directly and opens the same answer dialog used during launch. The task list and assignments paginate independently. A failed assignment request offers a retry without blocking ordinary tasks. An assignee without access to Task records gets the Inbox entry for pending requests and only the assignment list. Workflow answers and ordinary completion use separate commands. Neither a task checkbox nor dismissing the dialog advances a waiting process.

The block below the card title identifies the requested decision or form, its process and step, and links to the source record when present. The [answer dialog](../../mp-frontend/src/workspace/Actions.tsx) keeps the node and wait revision from the moment the assignee opens it. Validation and service errors preserve the draft. A conflict or access refusal refreshes the assignment before another attempt. The open card also checks every five seconds for a cancellation, access change or new question. If the previous question has gone, the old dialog stops offering a submission. A successful answer refreshes the inbox and displays the confirmation or the next question in the same card.

[Quick entry](../../mp-frontend/src/workspace/TaskQuickForm.tsx) expands downward on focus in the List tab, in an eligible board column and above related tasks on a saved card. The first edit or a control requiring candidate permissions opens a [private creation draft](RECORDS.md#editing-a-server-side-draft). Priority sits beside the title. The lower row uses the card schedule editor and shortcuts for today, tomorrow and next Monday in the user’s time zone. List and card entry add tags and a popover for further fields. Compact board entry supplies the destination. Enter submits from the title. Escape or leaving the whole control, including its popovers, discards the draft without a confirmation.

The list action **Add subtask** focuses quick entry with the parent title above it. A task card uses its own task as the parent. Both keep the parent and its list fixed, and preselect the board and column when visible and writable.

Saving a browser task draft with [`taskContext`](RECORDS.md#editing-a-server-side-draft) creates a subtask of the CRM record's root. The [draft writer](../../mp-backend/internal/postgres/task_card.go) resolves that root on the server and creates it when absent. Concurrent first entries share one root. The child inherits the root's list. A conflicting parent or list fails the save. The board and column are defaults when visible and writable. The child reaches the record through its parent so moving the child leaves no redundant direct link. A failed permission or validation check rolls back both tasks and the receipt. Quick entry in a CRM board column requires a record of that object. The draft sets the selected board and stage, or an explicit null board for the backlog, before saving with that record as its context.

Send JSON to `POST /tasks/query`. A response contains `items` in the usual record format, optional `unseen` task IDs for the caller and an optional `nextOffset`. Supply `limit` from 1 to 200 (default 50) and `offset` from zero. The server applies visibility before pagination.

The browser query accepts `includeAvatar` (default true) and `includeCover` (default false) for the same image descriptors as other record queries. The server checks file access, row scope and read access to the image field and its attribute. Projected fields receive the same [rule states](FIELD_RULES.md) as a live record list. Extra values needed for rule evaluation stay outside the projection. The [task list](RECORD_VIEWS.md#connected-workspace) requests the configured descriptor only when a thumbnail is enabled.

Set `"includeTotal": true` to receive `total`, the exact number of tasks visible to the caller in the requested scope across all pages. The count is independent of `limit` and `offset`, including when the page is empty. A scope with no visible tasks returns zero. Omitting `includeTotal` or setting it to false skips the count and omits `total`.

| Body | Selection |
| --- | --- |
| `{"scope":"all"}` | All visible tasks outside the trash, including completed and cancelled tasks |
| `{"scope":"inbox"}` | Visible ordinary tasks without a list, regardless of assignee or status |
| `{"scope":"mine"}` | All visible tasks assigned to the caller, including completed tasks |
| `{"scope":"unassigned"}` | Open and in-progress tasks with a readable, empty assignee |
| `{"scope":"today","timeZone":"Europe/Berlin"}` | Tasks scheduled during the local day or due that day |
| `{"scope":"week","weekStart":"monday","timeZone":"Europe/Berlin"}` | Tasks scheduled during the selected seven local days or due in the period |
| `{"scope":"mine","deadlineWeek":true,"weekStart":"today","timeZone":"Europe/Berlin"}` | My tasks due in the next seven local days including today, plus my tasks with a readable empty deadline |
| `{"scope":"overdue"}` | Unfinished tasks with a past deadline, using the scheduled end if the deadline is absent |
| `{"scope":"digest"}` | Open and in-progress tasks assigned to the caller with a deadline at or before the next 24-hour cutoff, including past deadlines |
| `{"scope":"list","id":"<list UUID>"}` | Tasks in the specified list |
| `{"scope":"board","id":"<board UUID>"}` | Tasks assigned to the board |
| `{"scope":"children","id":"<task UUID>"}` | Direct subtasks |
| `{"scope":"openChildren","id":"<task UUID>"}` | Readable unfinished direct subtasks |
| `{"scope":"openPredecessors","id":"<task UUID>"}` | Readable unfinished predecessors |
| `{"scope":"subtree","id":"<task UUID>"}` | All visible descendants, excluding the starting task |
| `{"scope":"crm","object":"Order"}` | Owning tasks and their descendants, plus explicit imported CRM placements |
| `{"scope":"root","object":"Order","id":"<order UUID>"}` | The record's owning task, if present and readable |
| `{"scope":"card","object":"Order","id":"<order UUID>"}` | Descendants of the owning task, excluding the owner |
| `{"scope":"context","object":"Order","id":"<order UUID>"}` | Direct links to a readable record, including its owner, without traversing the hierarchy |

The `card`, `root` and `crm` scopes require tasks enabled on the source. Reading a record never creates its root. A recursive selection follows only active, readable tasks and visible parent links. It then applies the board and date filters so a parent outside the window can still lead to an eligible child. A hidden intermediate task closes that route. An ordinary reference is discoverable through `context` independently of the hierarchy.

The [query validator](../../mp-backend/internal/core/tasks/workspace.go) checks the scope and date parameters before the repository reads any tasks. Filtering still requires permission to see the attributes that determine membership, even if the request omits them from `fields`. For example, an overdue selection checks `status`, `deadline` and `end` before counting or paging.

For `today` and `week`, supply an IANA `timeZone` or use the UTC default. A week starts on the current week's Monday by default. Choose `sunday` to start on Sunday or `today` for the next seven days including today. The server computes local midnight boundaries across daylight saving changes. These scopes include a task if its schedule overlaps the window or its deadline falls in the window, regardless of completion. They reject explicit `from` and `to` bounds. With `deadlineWeek` omitted, only `week` accepts `weekStart`.

Set `deadlineWeek` to true to intersect a scope with the [Week tab](RECORD_VIEWS.md) before counting or paging. The extra condition accepts deadlines from the start of the selected local week up to the following week, exclusive, plus null deadlines. Its field visibility guard also applies to nulls. The filter accepts `weekStart` and `timeZone` in every scope. For example, Today retains its one-day schedule or deadline condition even with this seven-day restriction.

For other scopes supply `from` and `to` together as RFC 3339 instants to select scheduled tasks overlapping that calendar interval. Outside `deadlineWeek`, these scopes reject `weekStart` and accept `timeZone` only for weekday grouping. The start is inclusive and the end exclusive. A deadline alone does not match this schedule filter. An event with only a start or a zero-duration milestone belongs to the interval containing its start. Use `inbox` for ordinary tasks without a list. Select the other sources from readable `TaskList` records and [catalog objects](QUERY_API_GO.md#object-catalog-and-row-actions) with `tasksEnabled`. Use a `list` or `crm` query for each such source. The server rechecks the list or CRM permissions on every page. The CRM object must allow manual relation targeting and read access. An explicit imported placement takes precedence over links to other records.

Pass `boardId` to any scope other than `board` to restrict the result to one readable board, or use `"none"` for tasks without a board. Request just the logical field names needed in `fields`, for example `["name","board","status","assignee"]`. Include `assignee` to receive unseen assignments. Omit `fields` for the full readable task projection. An empty array omits local values but keeps identities and versions.

Use the optional `relatedFields` array for [related display fields](QUERY_API_GO.md#related-display-fields). For example, `["list.name"]` requests the list title in each row’s `relatedValues`. The [repository](../../mp-backend/internal/postgres/task_workspace.go) applies task scope, board and date restrictions before counting and paging. It then uses the record page reader to check permissions on each link and target and enforce the page byte limit. Tasks retain their position order when the caller can read that field across the selection, with ID as the tie-breaker. Follow `nextOffset` even if the server returned fewer tasks than requested.

The [workspace List viewport](RECORD_VIEWS.md#connected-workspace) follows those offsets automatically near the end of the loaded tasks. After an error, **Retry** requests the same offset. The existing task query remains responsible for refreshing loaded pages when the scope changes on the server. Gantt and subtasks embedded in a card keep their own loading controls.

Send `{"id":"<task UUID>","version":2}` to `POST /tasks/seen` to acknowledge an assignment. A successful command returns 204.

### Task board columns

Add `groupBy` to `POST /tasks/query` to read independent [task board](RECORD_VIEWS.md#kanban) columns. For example, `{"scope":"mine","groupBy":"status","fields":["name","status","position"],"limit":30}` reads up to 30 tasks per status. The [column reader](../../mp-backend/internal/postgres/task_columns.go) applies the same scope, board, time and access restrictions as the list. It scans the grouping fields and any visibility dependencies in bounded batches, then hydrates the selected cards in task order. The first response shares the 200-record limit across columns. The page byte limit can shorten it further.

| Group | Column ID |
| --- | --- |
| `status` | Status key or `unplaced` |
| `stage` with a selected `boardId` | Stage UUID following the [board rules](#visibility-and-assignments), or `unplaced`. The `occupied` flag indicates an explicit visible stage assignment. |
| `board` with `boardId: "none"` | `none` for the list backlog |
| `assignee` | User UUID with a readable `label`, `unassigned` for an explicit null, or `unavailable` for an inaccessible or omitted assignment |
| `deadline` with `deadlineWeek: true` | Local date in YYYY-MM-DD form or `undated` for a readable null |
| `start` | ISO weekday from local start or deadline, or `undated` |
| Other single-select field | `option:<key>` or `missing` |

Include the grouping fields in the projection, including status for stage fallback and both available dates for weekday grouping. The optional `columns` array lists nonempty columns with their `id`, full authorized `total`, `revision` and any `nextOffset`. An absent column starts empty. The flat `items` array holds the corresponding cards. To continue, resend the selection with `column` set to that ID and `offset` set to its `nextOffset`, including zero. The response describes only that column, even if it emptied. A changed `acl` or column `revision` invalidates the old prefix. The revision covers ordered visible task IDs and versions, so a move can invalidate the offset even if the count stays the same.

### CRM links and task templates

Send `{"id":"<task UUID>","offset":0}` to `POST /tasks/contexts`. The [repository](../../mp-backend/internal/postgres/task_contexts.go) projects readable records into the [CRM field](LAYOUTS.md). Each item provides the object key, record ID and its title when readable.

For ordinary tasks, `multiple: true` selects a collection of direct references. Results are ordered by object and ID. Pass `nextOffset` as the next request's offset until it is absent. Only active records visible to the caller count toward a page. An existing reference can be detached only if its item has `removable: true`. The task's update and relate grants determine `canAttach`. Each change also requires read and relate access to the target.

The nearest CRM owner on the task or its parent chain takes priority over all direct references. The field then shows at most one protected record. An unreadable path or an archived or inaccessible owner leaves the field empty and locked. An explicit imported CRM placement keeps its single reference. If that placement has none, its first attachment must belong to the designated object. Additional legacy rows remain stored.

Send `{"id":"<task UUID>","version":2,"object":"Order","recordId":"<order UUID>","remove":false}` to `POST /tasks/context` to attach a record. Use `remove: true` to detach one ordinary reference. The server checks the task version, permissions and placement on each request. Each ordinary pair is unique. Repeating the same change returns 204 and preserves the task version. A multi-selection submits individual changes and reloads the surviving set even if a later request fails. This operation preserves the parent, list, board and CRM tree. A custom field cannot target a factory task through the metadata manager.

On the first page, `scope` identifies the authorized task workspace independently of any layout or direct CRM reference. A readable list takes priority. Otherwise the server uses the imported CRM or inbox location, then the visible CRM owner, then the inbox. An inaccessible placement can withhold the scope. The browser must not infer the inbox from a missing template.

The server returns `templates.compact` or `templates.detail` only for published [card layouts](LAYOUTS.md) in this scope. It checks access again on layout reads. A withheld or removed template returns 404 and the renderer loads the common card. Creation uses the ordinary creation layout.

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

Send the approved proposal to `POST /tasks/apply` with an `Idempotency-Key`. A stale version or a rejected change rolls back the full proposal. Refresh the affected records on a conflict. For a [branch transfer](#moving-a-branch-between-lists) include every descendant whose list changes. To resolve a dependency conflict, adjust the predecessor or successor dates the user can edit, then preview again. Scheduling checks never reschedule dependent tasks implicitly.

[Completion controls](../../mp-frontend/src/workspace/task-completion.ts) check the version, grants, field rules and allowed status options. Closing or cancelling first sends the proposed change to `/tasks/preview`. The server checks the entire affected graph, including collapsed, filtered and inaccessible tasks. After a successful preview the browser verifies that the action is still available. The server repeats its checks in the apply transaction, since related tasks can change without advancing the current task’s version. Reopening can use `/tasks/apply` directly.

Task detail, live and query projections that include `status` can carry [`ruleStates.status.requiresOutcome`](../../mp-backend/internal/postgres/task_outcome.go) when a board or type requires a result and the task's `outcome` is blank. The hint requires visibility of both task fields, the relation and the target's requirement. The projection need not include the result text or target ID. An absent hint gives no permission to bypass validation. A rejected completion with `task_outcome` requires a result before retrying.

[Column changes](../../mp-frontend/src/workspace/task-transition.tsx) from a saved task card or board preview the exact destination and any task positions together. A named column supplies `stageId` and derives its status on the server. A task in progress stays in progress between open columns. After a status-only update clears the stage, the card and named board display the first matching column. A manually ordered status board commits through the [kanban move](GO_PRESENTATION.md#kanban) to preserve its own revision and neighbor.

A required completion result goes into the same command. Transferring to another board or type checks the destination's requirements during preview. Cancellation columns do not require a completion result. Dismissing a result prompt leaves the task in place. Retrying with a result previews the complete command again. A stale version or lost permission refreshes the projection without a second write.

The header, list, subtask tree, card column and board controls share a pending lock per task. They retain the last confirmed status, column, position, checkbox and title styling until the server accepts the change. A failed preview sends no write. The [refusal message](../../mp-frontend/src/workspace/TaskTransitionAlert.tsx) can request a separate page of `openChildren` or `openPredecessors` links only after a refusal. The [workspace query](../../mp-backend/internal/postgres/task_workspace.go) checks access to the source, relationship, target task, reverse relation and target status. Hidden blockers still prevent the transition. An empty page leaves the reason visible without revealing names, IDs or links. Loading ordinary task pages never requests these links.

The [task editor](../../mp-frontend/src/workspace/TaskEditor.tsx), [task list](../../mp-frontend/src/workspace/Tasks.tsx) and [Gantt](../../mp-frontend/src/workspace/TaskGantt.tsx) use the same [review](../../mp-frontend/src/workspace/TaskPlanReview.tsx). The list and timeline share a [preview and commit handler](../../mp-frontend/src/workspace/task-plan.tsx). It shows the server projection, retains the original command and reuses its key if a response is lost. Cancel leaves the displayed rows in their original order. A successful commit reloads the authorized projection. A version conflict requires a refresh and a new preview. Dragging a booked task cannot replace its allocations. Use [reservation commands](GO_RESOURCES.md#task-consistency) for that operation.

The list and timeline [check the current grants and field rules](../../mp-frontend/src/workspace/task-model.ts) on drop and during review. All affected tasks require update permission. Changing a parent or predecessors also requires `relate`. The list and timeline accept `assign` or `relate` as a client hint for changing the assignee. The [assignee board](RECORD_VIEWS.md) requires `assign` on the current row. The server requires `assign` for the factory ownership relation. If a refreshed projection no longer permits a change, the review offers a refresh and withholds confirmation. The server rechecks permissions on every write.

### Moving a branch between lists

The [branch editor](../../mp-frontend/src/workspace/TaskEditor.tsx) takes a versioned task and optional destination fields. Changing the list loads all pages of the authorized `subtree` selection once for the proposal. The [planner](../../mp-frontend/src/workspace/task-model.ts) includes the original version of each descendant. The 200-task limit includes the selected task. A child omitted by a filter or lost permission cannot stay behind in another list because the server checks parent and child membership across the stored graph.

The selected task leaves its former parent only on explicit confirmation of the preview. Descendants keep their parent links. Use the chosen board or **No board** for a list transfer, retaining any board required by a task type. Incompatible requirements reject the transfer. A board change within the same list addresses only the selected task. When entering a board with custom columns, the editor selects a unique compatible column per task and asks the user to resolve missing or ambiguous matches. An open column accepts both `open` and `in_progress`, preserving ongoing work and its WIP count.

The [placement check](../../mp-backend/internal/postgres/task_boards.go) and [assignment check](../../mp-backend/internal/postgres/task_assignment.go) follow descendants when the parent changes. Losing an inherited CRM placement cannot leave a task on its former CRM board. The server checks [bookings](GO_RESOURCES.md#task-consistency), deadlines and task permissions on preview and commit. A stale version, lost access or unavailable destination invalidates the review. The editor reloads the authorized selection before another preview. Legacy import preserves unplaced tasks even if their type now requires a board. Native moves enforce this requirement.

### Moving tasks in a list

The [record list](../../mp-frontend/src/ui/records/RecordList.tsx) reports the destination siblings, insertion index and parent for both pointer and keyboard drops. In a flat list, moving a row only changes its position. In a hierarchy it can also change the parent within the same task list. Changing the parent requires permission to update the link and a readable current endpoint. An unloaded parent cannot be treated as an empty link. Use the branch editor for a move between lists.

The [ordering adapter](../../mp-frontend/src/workspace/task-order.ts) uses the positions returned by the workspace query. Unassigned positions sort last. A gap allows a single write. For tied or consecutive positions it finds the smallest window of editable siblings with enough space for distinct integers. This limits unrelated version changes compared with renumbering an entire list. Each affected row needs current update rights and a matching version. If a move needs space beyond the loaded page, load more tasks before trying again. A move that would exceed the command limit cannot be split. Ordering belongs to the task, so other views ordered by position reflect the same change.

The same [invariants](../../mp-backend/internal/postgres/task_checks.go) apply to generic record commands, imports, workflows, deletion and restoration. Only the final state is checked across a coordinated plan.

The transaction selects checks from the [pending journal](GO_HISTORY.md#commit-boundary). A normal update contributes changed scalar attributes and relation endpoints. Preview uses the addressed fields before the journal has removed unchanged values. Creation, deletion and restoration select every applicable check. Purging an inactive record does not change the active schedule.

Each check starts from its own task IDs and follows the relevant indexed links. For example, changing an end time also checks direct successors and children. Updating a title alone needs no scheduling or reservation query. When adding an invariant, include changes on both sides of each relation it reads.

The [column check](../../mp-backend/internal/postgres/task_stages.go) restricts the selection to changed task IDs and tasks in edited columns. On a status-only edit it omits the column lookup over tasks entirely. An empty array parameter in that branch can otherwise make PostgreSQL choose a generic plan that scans the whole board. Entering a board also checks that a task has a column when the board defines any.

Parent and predecessor edits and lifecycle changes trigger a single scheduling graph check. A parent depends on its children for its finish, and a successor depends on its predecessors. The recursive query starts at affected edges and walks both sets of inputs through separate indexed lookups. It visits each origin and reachable task pair once. A child can also be its parent's explicit predecessor. Making that child depend on its parent would create a cycle even when both tasks have no dates.

PostgreSQL batches these checks in the writing transaction. A WIP check locks the affected boards with limits in UUID order. Tasks leaving a board can only free capacity. [Serializable isolation and retries](TRANSACTIONS.md#conflicts-and-retries) protect concurrent graph decisions, including changes to different records that would jointly form a cycle. The timer worker locks the matching schedule revision and reservations retain their [resource locks](GO_RESOURCES.md#authorization-and-concurrency). The terminal history append still orders commits.

| Issue code | Condition |
| --- | --- |
| `task_schedule` | Start, end and deadline must be ordered. A supplied `duration` equals elapsed seconds from start to end. Only a milestone has equal start and end. |
| `task_cycle` | The combined graph of child-to-parent and predecessor-to-successor edges must be acyclic. |
| `task_parent` | Parent and child share a list. A child's scheduled interval and deadline must respect the parent's available bounds. Finish or cancel children before closing their parent. |
| `task_dependency` | A successor starts no earlier than the predecessor's end. Starting work or completing requires all predecessors to be completed or cancelled. A conflict can involve a private task. |
| `task_destination` | The selected list, board and type must be active and compatible. |
| `task_stage` | A selected column must belong to the board and agree with the resulting task status. Entering a board with columns requires a matching destination. |
| `task_rebook` | [Confirm a new role](GO_RESOURCES.md#synchronizing-the-task-assignee) for the synchronized booking. |
| `task_assignment` | The assignee needs read access to the task, its list membership and any CRM placement. |
| `task_list_assignments` | Confirm the [affected assignments](#visibility-and-assignments) before changing list access. |
| `task_outcome` | A board or type with `requireOutcome` requires nonblank `outcome` on completion. |
| `task_wip` | The board's `wipLimit` counts tasks whose `status` is `in_progress`. Other states are `open`, `completed` and `cancelled`. |
| `task_recurrence` | A repeat rule requires a supported unit, time zone and compatible weekday options. |

## Recurrence and reminders

The schedule anchor is `start`, falling back to `deadline` and then `end`. A reminder or repeat requires an anchor. Use `repeat` of `day`, `week`, `month` or `year`, `repeatEvery` from 1 to 365, and an IANA `repeatZone`. Optionally supply an inclusive `repeatUntil` instant. Weekly rules can specify `repeatWeekdays` using `mon` through `sun`. A monthly rule can pair one weekday with `repeatNth` from 1 to 5 or −1 for the last occurrence. Missing fifth occurrences skip that month.

[Calendar arithmetic](../../mp-backend/internal/core/tasks/repeat.go) retains the original local day and wall clock. A short month clamps the day to its last day. A series starting on January 31 returns to March 31 after February. Overlaps use the earlier instant. Gaps advance by the size of the offset change. The remaining timestamps shift by the same elapsed interval. With `afterCompletion` the next occurrence is calculated from completion and waits until the task has actually completed.

The [timer worker](../../mp-backend/internal/postgres/task_jobs.go) records the series, ordinal, revision, anchor and next due instant alongside the task. Queue admission commits with the record. A stale ticket is a no-op. The successor, its next ticket and the previous job's completion commit together. The successor starts open and keeps the scheduling template, tags and parent. A CRM owner inherited from the parent already supplies the context. For an ordinary task the worker copies every active direct CRM reference. It rechecks the scheduling actor's current permissions and rolls back creation if a reference cannot be read or attached. Previous outcomes and predecessor links do not carry over.

The worker copies only active system tags in their selected order. It skips deleted and inactive options because the successor is a new assignment. The original task retains its stored keys. If the actor loses read access, the worker verifies that the stored collection is empty before omitting it. Normal creation checks still apply to the successor, including write permissions.

Manual boards create the next task without reserving time. For a positive interval on a board with [automatic booking and resources](GO_RESOURCES.md#task-consistency), the worker checks the whole shifted interval and books every required resource in the same transaction. It retains the required quantities, the booking name and a performer if that person is a required resource. Optional allocations do not repeat. If a completed task has released its booking, each required resource gets one unit and the readable board name labels the booking. This keeps private task titles out of shared calendars.

Insufficient capacity, a resource WIP limit or closed working hours put the new task in the [resource calendar backlog](GO_RESOURCES.md#browser-operations) with its shifted start, end and duration. No resource is occupied. An existing deadline shifts normally and the requested interval can anchor the series even without a deadline. New series still need an explicit anchor. A permissions failure or invalid reservation rolls back the job. A competing write can force the transaction to repeat the availability decision.

An assignment can generate `task_assignment` in the recipient's [inbox](GO_COLLABORATION.md). Set `reminderMinutes` for a `task_reminder` that many minutes before the anchor. An active assignment with a deadline schedules a `task_digest` at 08:00 UTC on the due date. A recipient gets at most one digest signal per UTC day. Open the digest query to resolve the current list. Delivery and inbox reads recheck visibility. [Task workflow events](GO_WORKFLOWS.md#triggers-and-human-work) use the same journal as ordinary record changes.

## List boards and backlog

A [board](../../mp-backend/internal/postgres/task_boards.go) can belong to a `TaskList` through `listId` or to a CRM object with tasks enabled through `crmObject`. These fields are mutually exclusive and can only be assigned on creation. A list can own several boards. A task on a list-owned board must belong to that list. A CRM board requires an existing placement in that object's workspace, including inherited CRM links and imported placements. Selecting the board alone cannot establish that placement. Private list membership also limits access to its boards and columns. Built-in filters such as Today use [personal grouping](RECORD_VIEWS.md) and do not own boards.

The [board candidate query](QUERY_API_GO.md#relation-candidates) uses the task's own list, including its legacy binding, or its authorized CRM placement. A required board on the task type further restricts the result. Tasks without a list receive no list boards. A previously assigned standalone board can remain visible. Draft creation and moves can preview the destination without committing the task. The write transaction checks the actual destination again.

Use the ordinary `TaskBoard` query with `{"field":"list","op":"has","value":"<list UUID>"}` or `{"field":"crmObject","op":"eq","value":"Order"}` as its filter. The first uses the logical relation name `list`. Writes use `listId`. For an older list with a separate `boardId` binding, include that readable board once alongside the owned boards.

A `TaskType` without a board applies across lists. Opening it from [list settings](NAVIGATION.md#task-lists-and-folders) leaves it unbound. A type with a board requires that board on every newly assigned task. A type edit retains its ID and all task references. The [browser schema](../../mp-backend/internal/postgres/record_schema.go) supplies the protected workload choices for a readable `personMode` field. The form shows the factory WIP default and submits only edited fields, leaving the server to apply defaults. [Task graph checks](../../mp-backend/internal/postgres/task_checks.go) reject incompatible changes to the required board or result. The [capabilities query](../../mp-backend/internal/postgres/record_capabilities.go) withholds deletion and archival while any active task uses the type, without disclosing the tasks. The [lifecycle preview](../../mp-backend/internal/postgres/cascade.go) and commit each check the graph again to catch intervening assignments.

Creating a list also creates **Основная** unless the same transaction supplies a board. Each new owned board starts with four ordinary editable columns, **Новый**, **В работе**, **Завершен** and **Отменен**. The first two keep tasks open. The last two set the corresponding terminal states. The server keeps any explicit columns supplied with the board. The graph writer checks creation, field and link grants on every explicitly submitted board or column. If the caller lacks creation rights, the server can still initialize the fixed structure for the authorized parent. That permission is confined to the server-generated rows and fields. Expanding this command in a save hook fails. Neither the parent command nor the resulting records grant access to unrelated boards or columns. Any failure rolls back the entire operation.

[Catalog reconciliation](../../mp-backend/internal/postgres/task_board_upgrade.go) supplies missing boards for existing lists and CRM workspaces after registration. It checks active boards under the publication lock after imported records are available. Standalone boards from earlier versions remain usable. A legacy `TaskList.board` still counts for its list and can be shared across lists. The server preserves that binding because inferring one owner could hide an existing board from other lists. A list can also use its own new boards alongside that legacy selection.

**Без доски** is the workspace query with `boardId: "none"`. Its tasks have no board or column and keep their state, including in lists with an older board binding. It is independent of the scheduling backlog for tasks without reserved time.

The [lifecycle transaction](../../mp-backend/internal/postgres/records_trash.go) checks the remaining boards for every affected owner, including multiple deletions in the same request. Serializable retries protect concurrent decisions. The last board of a surviving list or CRM workspace cannot be deleted. Deleting any other board archives its columns and moves its active tasks to **Без доски** through the normal batch writer. Missing permissions on any affected task, invalid updates or exceeding the shared cascade limit roll back the operation. Restoring a board restores its cascaded columns. Previously released tasks keep their current assignments. Deleting an eligible list archives its owned boards with it. For a dependent board or column whose deletion grant is absent, the [cascade](../../mp-backend/internal/postgres/cascade.go) can include the caller's own dependent rows after verifying that their physical parents are part of the same transition. This applies equally to restoration. Standalone deletion and restoration still require the corresponding management grants.
