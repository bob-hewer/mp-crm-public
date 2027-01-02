# Boards, calendars and dashboard data in Go

## Shared selection and invalidation

Use [record queries](QUERY_API_GO.md) for a table, compact list or picker and the [export API](GO_JOBS_API.md) for files. A browser can request the additional projections below with a session, trusted Origin and CSRF header. Each is a POST under `/api/web/presentation`. The [browser contract](../ARCHITECTURE.md#browser-and-integration-api-contracts) includes request and response schemas.

[Presentation](../../mp-backend/internal/core/presentation) narrows the supplied `query` using the table's filter language. [PostgreSQL](../../mp-backend/internal/postgres/presentation.go) builds the same authorized selection as the table. Every column or source in one request uses one serializable snapshot. Invalid criteria fail the request. Never fall back to an unfiltered selection. A draft or candidate selection stays on the picker endpoint.

Request only the necessary logical fields. Board and calendar queries support the [record image options](GO_IMAGES.md#record-images-in-collections). To request identity and version alone, pass `{"fields":[],"includeAvatar":false}` in the query. Calendar mappings add their own fields. Fetch [row actions](QUERY_API_GO.md#object-catalog-and-row-actions) only for the visible IDs that need controls. Match each hint by ID, version and catalog revision. Writes always recheck permissions.

Boards and `records` datasets also accept [related display paths](QUERY_API_GO.md#related-display-fields) in `query.relatedFields`. Keep `query.fields` for local fields and send an empty array when showing only related values. The shared page reader checks each readable relation and returns the permitted attributes in each row's `relatedValues`. Readable target objects enter the subscription scope. Calendar sources, activity and aggregate queries reject this display option.

Every read here returns `scope` with catalog `revision`, `acl` revision, `objects` and a committed event `cursor`. Resume [object subscriptions](LIVE_UPDATES.md#go-browser-protocol) after that cursor. Invalidate related pages, counts and widgets when any listed object changes. A row outside the current page can enter the selection. Drop all cached results after an identity, catalog or ACL change, missed updates or reconnect. Refresh time-relative queries when their time context changes.

The scope includes readable sources of virtual calculations used by a projection, filter, sort, group or measure. For example, changing a company's limit can change a sum over purchases without advancing any purchase version. Subscribe to both objects and repeat the aggregate on a change to either. Follow virtual inputs transitively up to a stored value, whose own object reports changes. The server applies the [program visibility rules](CALCULATIONS.md#computed-fields-in-go) before exposing dependency names. A private calculation still returns its independently authorized result. Its undisclosed sources cannot be followed through this scope.

The [React presentation hook](../../mp-frontend/src/workspace/presentation.ts) follows up to four object journals per subscription group, leaving room for other views under the connection limit. Boards, calendars, dashboards and workspace totals also reread their visible HTTP selections every 15 seconds to cover wider dependency sets and time-dependent criteria. [Tables on saved cards](#totals-for-a-relation-table) use change notifications. A revision mismatch invalidates the response. A journal reset reloads the account and CRM queries.

An individual row can be reused across modes under that scope only for the same object, ID, version and field projection. Reusing an entire page also requires identical criteria, sort, position, page size and count request. Include the group predicate or calendar boundaries and mappings when comparing criteria. A column's page and a records widget have the ordinary query page shape. Separate endpoints let the client refresh one widget, source or column independently.

The [root limit](RECORDS.md#root-record-limit) applies across all streams in the request. The default per stream is the smaller of 50 and 200 divided by the number of streams, rounded down. Reduce explicit limits if their sum exceeds 200. Columns and calendar sources also share a 4 MiB page budget. For HTTP 413 narrow the request or load streams separately. An invalid cursor requires restarting that selection.

## Kanban

Both `POST /kanban` and `POST /kanban/move` require a filterable single-select `enum` as `groupBy`. Catalogs can be fixed or extensible. Column values are option keys or null. Boolean fields remain available for filtering and analytics. Send `POST /kanban` with columns in display order. Each entry in `columns` in the response is a table page with its own `total` and optional `nextCursor`. To load more for one column send just that column with `cursor` and the unchanged base query. A null value selects readable empty values. Use the record schema for configured options.

```json
{"object":"Deal","groupBy":"phase","columns":[{"value":"new"},{"value":"done"},{"value":null}],"query":{"fields":["name","rank"],"sort":[{"field":"rank"}],"limit":10}}
```

The [board reader](../../mp-backend/internal/postgres/presentation.go) evaluates live field rules on every page. The response supplies `ruleStates` for the projected fields so [cards](RECORD_VIEWS.md#kanban) can honor visibility and editability. Rule inputs remain internal unless independently selected. Writes still undergo the regular record permission and rule checks.

Automatic order uses the ordinary query sort and ID tie-breaker. For an ordinary group use `POST /kanban/move` with the object, record ID, record version, grouping field and destination value. The optional pair `orderField` and `order` updates a business attribute with the move. For a pipeline stage use the card's [transition preview and transition](GO_PIPELINES.md#read-and-transition-a-card). The record writer rejects ordinary changes to a pipeline stage.

For manual order send `manual: true` to `POST /kanban` and omit `query.sort`. The response adds a positive `boardVersion`. The [board store](../../mp-backend/internal/postgres/board_order.go) shares a revision and record positions across views of one object grouped by the same field. A position applies only in its recorded column. Unpositioned records follow positioned records, with UUIDs breaking ties. The cursor includes the order mode and revision in its fingerprint and carries only the last readable card ID as its position. On continuation the server looks up that card's rank under the same query and current authorization. This extra lookup keeps private positions off the wire and prevents a skipped card if a preceding row leaves the selection. If the boundary card disappears, restart from the first page.

The [view settings](../../mp-frontend/src/workspace/record-view-settings.ts) store the grouping field and order mode per tab. Automatic order uses the selected sort criteria on current values, so changes to a sort key take effect without rewriting other cards. Two tabs grouped by the same field can have different automatic sorts but share one manual order. Grouping by another field gives the board an independent set of positions. No per-board column is added to the record schema.

Before a scalar update the [record writer](../../mp-backend/internal/postgres/records_rows.go) releases a manual position if its column differs from either the previous or the incoming field value. Checking both prevents a stale position from an earlier installation from taking effect when a card returns. A manual move places the card again in the same transaction. An ordinary edit leaves it unpositioned in its new column. Updating another field or writing the current value preserves a valid position.

Send a manual drop to `POST /kanban/move` with `position` and without `orderField` or `order`.

```json
{"object":"Deal","id":"f30bf683-20ab-407a-b45d-b220cd9852b7","version":3,"groupBy":"phase","value":"done","position":{"boardVersion":7,"after":"8332c5bd-9ad5-4db4-b4b4-c34be2a21360"}}
```

Specify at most one readable neighbor in the destination using `before` or `after`. The absence of a neighbor appends at the end. A drop after the last loaded card uses `after` even if further pages exist. The server verifies the record and board versions and update access to the grouping field. It computes the order over the complete active destination column, retaining the relative order of hidden and unloaded cards. This costs a column scan and sort on a drop. Only changed position rows are written. A same-column move advances the board revision without editing any business fields or creating a new stage visit.

On a manual `Task` board grouped by `status`, [preview the task change](GO_TASKS.md#preview-and-commit) before moving between columns. To save a completion result with the drop, include the same nonblank text as top-level `taskOutcome` in `POST /kanban/move` with `value` set to `completed` and the original `position`. This optional field is invalid on pure reorders, pipeline moves and all other destinations. If a reservation conflict requires confirmation, carry the previewed `bookingBacklog: true` or `rebook` decision at the top level of that manual status move. The two are mutually exclusive and rebooking requires `values.assigneeId`. The task writer rechecks field access and the task graph in the transaction that places the card.

A cross-column move and its positions share a serializable transaction and an idempotency receipt. For a stage change preview the ordinary transition first, then include its `modelRevision` and `values` together inside `position`. The destination stage comes from `value`. The same transition writer rechecks permissions, required fields and capacity. A stale board, failed record command or invalid neighbor rolls back both the move and its effects. The [React board](RECORD_VIEWS.md) refreshes after a successful move. An independent open board observes a pure reorder on its periodic refresh.

A board can add one field reduction per column to the server's row counts. The client resolves the logical field against the reader's schema and requests one grouped analytics dataset for the same search and filter. This avoids separate requests per lane and keeps totals independent of pagination. The two requests share journal subscriptions but can observe different commits. A mismatched access revision or failed reduction suppresses the totals and offers a retry. An empty column has zero sum and count. A missing result for a populated column stays blank.

### Column conditions

A browser `required` issue with `params.canSupply: true` confirms that the column writer checked input access in the proposed state. Use that state for the indicated field of the matching record in the transition dialog, even if the field is hidden on the original card. Keep the schema and action restrictions. A plain required issue grants no override. Every submission rechecks access.

The [record writer](../../mp-backend/internal/postgres/kanban_conditions.go) owns entry, exit and direction checks. A view can display a value, hide it or change its order. The checks belong to the underlying state and run once per changed field regardless of open tabs. The [shared editor](../../mp-frontend/src/workspace/ColumnRules.tsx) uses the existing [dynamic conditions](FIELD_VALUES_GO.md#dynamic-rules) for three kinds of source.

| Source | Owner and identity | Editing contract |
| --- | --- | --- |
| Single-select field | `settings.kanbanColumns` on the object, unique by `field` and option `key` | After preview the administrator [publishes](../../mp-frontend/src/workspace/column-publication.ts) the complete authored object or the factory object’s editable override at the observed revision. Option edits require separate catalog rights and can accompany that publication. Other fields using the catalog keep their own conditions. |
| [Pipeline](GO_PIPELINES.md) | The selected graph’s stage | Use the existing `entry` and `exit` properties. The pipeline owns its stage field exclusively. |
| [Named task column](GO_TASKS.md#task-board-columns) | A TaskStage record, keyed by its ID | Administrator-only `columnRules` on browser create, versioned update and single-record read. Conditions bind to Task fields. The [store](../../mp-backend/internal/postgres/task_column_rules.go) shares the stage transaction and permanent deletion. It belongs to full installation backups. Configuration-only exchanges exclude system records. |

For installations that predate the task column rule store, the [read-only catalog check](GO_METADATA.md#physical-storage-and-publication) reports a pending migration even when the catalog digest is unchanged. The migration adds an empty store and preserves existing columns and versions. A missing or replaced store after registration requires recovery.

A field example checks for partial payment before leaving a column.

```json
{"kanbanColumns":[{"field":"status","key":"waiting","exit":[{"field":"balance","op":"lt","value":{"field":"amount"}}]}]}
```

The [compiler](../../mp-backend/internal/core/expressions/columns.go) binds enabled conditions to the same candidate and permissions as dynamic field rules. A newly created record enters its initial column. On change, the writer checks exit from the previous value, any [pipeline transition rules](GO_PIPELINES.md#transition-rules) and entry to the proposed value. Returning to a column checks entry again. A rank change, an unrelated edit or assigning an unchanged value performs neither check. Independent field rules, pipeline routes, required fields, task constraints and capacity still apply. Draft and command previews use the proposed graph. The write repeats the checks in the transaction, including for batch commands, API keys, imports and workflows. A failed check leaves both the record and its position unchanged. An unreadable input denies the operation without disclosing the value.

The browser reads `kanban.entryConditions`, `kanban.exitConditions`, `kanban.transitions` and `kanban.manage` from the editor schema. The [installation switches](../../mp-backend/README.md#environment-variables) are independent and participate in the editor cache tag. A disabled direction has no editor and no runtime predicate. Task reads fetch only enabled properties, and stage updates omit untouched properties. An empty array clears a submitted direction. Metadata publication still validates the complete authored document, including saved conditions for a later restart. Preserve those properties when changing unrelated settings. New rule types should extend the same source, capabilities and change detection so previews and writes stay aligned.

### Required fields

Each [column source](#column-conditions) can store `required` for entry and `exitRequired` for exit. Each list accepts up to 200 distinct field keys. The editor exposes the respective controls through `kanban.entryRequired` and `kanban.exitRequired`. The [installation switches](../../mp-backend/README.md#environment-variables) enable entry by default and leave exit disabled. Turning off either switch preserves its settings, removes that control and excludes that list from the runtime checks. The requirements of a pipeline edge, independent field rules and task completion still apply.

The [writer](../../mp-backend/internal/postgres/kanban_conditions.go) checks entry on creation and return, and exit when the actual column changes. A reorder within a column skips both. Preview and commit evaluate the candidate after defaults, placement, transition effects and [before-save processes](GO_WORKFLOWS.md#column-automations). An allowed zero or false counts as present. Missing relations use the proposed membership. A missing field that the caller cannot fill leads to a permission refusal without returning its value.

The browser first previews the proposed change through `POST /api/web/records/{object}/{id}/validate`, [transition preview](GO_PIPELINES.md#read-and-transition-a-card) or the [task plan](GO_TASKS.md#preview-and-commit). It combines missing fields and any missing task outcome in one [dialog](../../mp-frontend/src/workspace/TransitionDialog.tsx). Cancel leaves the card in place. Correctable errors retain the edits. A retry previews the amended command and the writer rechecks access, versions and values in the transaction that moves the card.

On an ordinary board, pass those edits as optional top-level `values` in `POST /api/web/presentation/kanban/move`. Use normal record inputs. Keep the grouping key, any explicit order field and any separately supplied `taskOutcome` outside `values`. Pure reorders and pipeline moves reject top-level edits. A manual pipeline move uses `position.values` with its model revision.

### Related task conditions

For a Task column, **Check task** in the [condition editor](../../mp-frontend/src/workspace/Filter.tsx) applies a group to the current task, its parent or one direct subtask. Choose **Any matching subtask** to require a match or **No matching subtask** to block it. Put all tests for one subtask in the same group. Two separate groups can match different subtasks. In a named list board, the board picker searches the list. In an AND group with a specific board the column picker searches that board.

For example, the following entry condition blocks a parent while a direct subtask is in a particular column of another board in the same list. With no subtasks it passes.

```json
{"entry":[{"op":"not","args":[{"op":"exists","field":"subtasks","args":[
  {"op":"and","args":[
    {"field":"board","op":"has","value":"c306392d-e333-43df-80b9-8dfc6efc76c1"},
    {"field":"stage","op":"has","value":"b4887e3a-5502-47bf-bf64-939a8d6f697d"}
  ]}
]}]}]}
```

The `exists` operator takes `parentTask` or `subtasks` and exactly one ordinary Task filter. It is available in Task column and pipeline transition conditions. It shares the outer filter's depth and size limits. A parent test requires a parent. Wrapping it in `not` also accepts an absent parent. The [evaluator](../../mp-backend/internal/postgres/task_column_relations.go) checks each member against the whole filter, including its own [effective column](#allowed-transitions). The independent `status` field keeps its actual value. The inferred column stays local to the condition.

The evaluator checks both endpoints of the hierarchy link, every member and all input fields using the caller's access. An incomplete selection or a protected input prevents the move even under negation. The ordinary rule limit of 500 direct links applies. The card preview overlays changes to linked tasks and the writer checks the final graph again within the save transaction. A successful preview cannot authorize a later move after a related task changes. The [task hierarchy and completion checks](GO_TASKS.md#task-relationships) always apply.

### Allowed transitions

The [column menu](../../mp-frontend/src/workspace/ColumnTransitions.tsx) shows a check mark beside each permitted destination. For field and task columns this submenu requires administrator access, an editable source and `MP_KANBAN_TRANS=true`. The setting defaults to `false`. Turning it off keeps the configuration, hides this menu and skips the additional route checks. [Pipeline transitions](GO_PIPELINES.md#capacity-history-and-workflow-requests) use their own graph and remain available independently.

A field column’s `disabledTargets` lists option keys on that field. For example, `{"field":"status","key":"waiting","disabledTargets":["paid"]}` blocks the move from waiting to paid. Omit the list to allow every direction subject to all other constraints. Each direction is independent. The writer rejects a prohibited change with `kanban_transition`. The rule applies equally to a card edit, a board move and an API write. The metadata publisher validates the source and destinations, including while enforcement is suspended. The factory Task object accepts the administrator’s local override for `kanbanColumns` while protecting its status definitions.

For a named task column, `columnRules.disabledTargets` lists distinct UUIDs of other active stages of the same board. A versioned patch can change only this property. [Placement resolution](../../mp-backend/internal/postgres/task_column_changes.go) checks both the old and the proposed column. It uses the explicit stage, or the first stage by source position and ID matching the task outcome when the reference is empty. Open and in-progress tasks use the open outcome. This fallback preserves the stored empty reference and ignores personal column order and visibility. A task without a board has no named column. A status change can therefore cross a named column boundary even when a card or integration supplies only a status. An explicit destination distinguishes stages with the same outcome. Task completion, booking and capacity checks remain in force.

The same three sources accept `entryAutomations` and `exitAutomations`. The [workflow phase contract](GO_WORKFLOWS.md#column-automations) defines their values and execution. The editor reads `kanban.entryAutomations` and `kanban.exitAutomations` independently of the condition switches. Disabled properties stay in the authored settings and the task column store. They do not cause a runtime workflow lookup.

## Object and global calendars

The [global calendar adapter](../../mp-frontend/src/workspace/calendar-model.ts) splits the selection into two kinds of streams. Object calendars use the presentation request below. Inbox, task lists and task-enabled CRM sources each use a separate [task query](GO_TASKS.md#browser-workspace) with the same visible range converted to instants. This preserves list visibility and CRM context checks. A task stream advances by offset and carries no presentation cursor. If several selected lists return a task, the adapter keeps the highest visible version for that task ID. Ordinary links never combine events.

When both a CRM object and its task list are selected, the adapter sends `preferRoot: true` on the record schedule stream. The server checks confirmed ownership against the entire readable CRM task selection, including row and interval access, independently of task offsets. It removes the paired record after paging and preserves the original cursor and count. Continue even from an empty page with a cursor. Inconsistent projected intervals return HTTP 409. The separate deadline stream uses the record field and its movement permissions.

The sidebar reads records with a null schedule start from visible sources through the ordinary authorized record and task queries. A CRM task query also accepts `excludeRoots` without a window for the exact `start isNull` filter. When both sources are selected the unscheduled list keeps the owner and omits its mirrored task. Moving between the sidebar and calendar writes the schedule through a versioned record update.

Personal `calendar.showRoots` defaults to true. Turning it off sends `excludeRoots: true` to each CRM task window. The task query removes confirmed roots before counting and paging. The record stream still prefers those readable roots to keep their duplicate events hidden.

Send `POST /calendar` with one to sixteen sources. Each source can have an independent filter, projection, limit, count request and continuation. The server orders by start then ID. It merges the requested pages chronologically and returns `items` with a zero-based `source` index, `allDay` and ordinary projected `row`. Map fields from `row.values` using that source's keys. Optional titles and colors remain subject to row-level visibility. The parallel `sources` array contains each total when requested and `nextCursor` when another page exists. To continue, pass that source's cursor in its `query`. Merge the returned page into the visible set by source and record ID.

```json
{"from":"2026-03-08","to":"2026-03-09","timeZone":"America/New_York","sources":[{"object":"Visit","startField":"starts","endField":"ends","titleField":"name","colorField":"color","query":{"includeTotal":true}},{"object":"Holiday","startField":"day","titleField":"name"}]}
```

The local dates define a half-open range. Both mapped endpoints must have the same kind. Calendar `date` values stay unchanged and imply all-day events. For `datetime` the server resolves each day boundary separately in the requested IANA zone. A repeated midnight uses its first occurrence and a skipped midnight starts at the transition. A spring weekend can therefore have a 23-hour Sunday. An interval overlaps if it has positive duration, starts before the upper bound and ends after the lower bound. With neither an end nor a duration, a point is selected by its start. Sort and filter permissions must cover the selected start field. End values used for overlap need filter access.

When both `date` fields match the start and end of the [object schedule](GO_TASKS.md#synchronizing-a-crm-record-and-its-root-task), the stored end is the last occupied day. Equal dates represent one day. The server includes that day when checking overlap before pagination. The browser advances the returned end by one local calendar day for display. A move still sends the exclusive boundary, and the server subtracts one calendar day before saving that mapped end. Other pairs of calendar fields retain an exclusive end in storage.

For a `datetime` start, `allDayField` may name a boolean and `durationField` an integer number of seconds. An explicit end takes precedence. With a missing end, a positive duration supplies the interval. A whole-day flag and a duration divisible by 86400 select civil days in the requested zone. Other durations use elapsed seconds. The [calendar selection](../../mp-backend/internal/postgres/presentation.go) resolves filter permissions for all fields used in the overlap test and applies the lower boundary before counts and pagination. Comparing the duration with the distance to the boundary avoids overflowing timestamp arithmetic on large integers. The browser receives the projected inputs and the event flag. Datetime values keep their offset-aware representation even for all-day events.

The [workspace calendar](../../mp-frontend/src/workspace/Calendar.tsx) applies the [shared resize step](PREFERENCES.md#calendar-timing) to the displacement of the dragged edge. Its FullCalendar plugin adjusts the change before preview and submission, preserving off-grid times on both edges. A shortening stops at the last step that leaves a positive interval. A zero change sends no request. The plugin leaves whole-event drags, all-day events and the five-minute grid unchanged. Resource timelines and Gantt views keep their own scale.

Clicking a free time slot opens a [creation draft](RECORDS.md#editing-a-server-side-draft) for the shared default duration. A drag uses FullCalendar’s selected start and exclusive end verbatim, independent of the default and resize step. Day cells and the all-day row use whole local days. The [calendar adapter](../../mp-frontend/src/workspace/calendar-model.ts) converts a mapped date end back to its stored form and computes duration in seconds. For a duration-only whole-day mapping, each civil day contributes 86400 seconds. A schedule with two timestamps stores the elapsed duration between them.

The [global creation selector](../../mp-frontend/src/workspace/calendar-creation.ts) combines the current catalog’s create permission with the authorized schema and calendar mapping. A timed interval needs a writable timestamp start plus an end or duration. Date-only pairs accept whole days. Read-only and point mappings remain available for viewing. The first eligible object opens in its [calendar creation mode](RECORD_CARDS.md#panel-and-navigation). Changing objects replaces the current route and applies the same interval to the new type. The card frame and header stay mounted when both objects use the same opening mode. Each object keeps its private draft and local edits, which reappear when the user switches back. Only the active draft can create a row. After creation or [discard](RECORD_CARDS.md#editing-and-leaving), the browser requests deletion of the other drafts using their known revisions. A newer version survives a conflict. Unreachable drafts expire normally. A failed switch keeps the original editor and its input.

The task option occurs once, independent of the list filters. Creating from the global calendar leaves the ordinary list empty, so [Inbox](GO_TASKS.md#browser-workspace) supplies the event. A list calendar retains its list ID, and a CRM list retains the owner selection requirement. Calendar selections never add provisional records to query results. After a successful save the active calendars refresh from the server.

Use `POST /calendar/move` to drag or resize. Send the complete target interval in the [field value format](FIELD_VALUES_GO.md), preserving dates or explicit offset timestamps. End is exclusive and must follow start. For a point omit the end and duration properties. Supply `end` when either `endField` or `durationField` is mapped. The server writes the selected fields together and derives duration in whole seconds. For whole-day duration moves, send `dayZone` as an IANA zone. Both instants must be local day boundaries, and a civil day contributes 86400 seconds even across a clock change.

```json
{"object":"Visit","id":"f30bf683-20ab-407a-b45d-b220cd9852b7","version":3,"startField":"starts","start":"2026-03-08T09:00:00-04:00","endField":"ends","end":"2026-03-08T10:30:00-04:00"}
```

Both move requests require `Idempotency-Key`. The adapter maps the command inside the pinned [record transaction](RECORDS.md) and returns the saved row. Retry a lost reply with the same body and key. Preserve pending edits on validation failure. On a version conflict reload the record before submitting a revised command with a new key.

## Dashboard datasets and table totals

The [dashboard](../../mp-frontend/src/workspace/Dashboard.tsx) opens from Home in the CRM menu. The active tab menu starts personal customization or, for administrators, editing of the shared default. The editor uses Shell tabs and React Grid Layout with twelve columns. The dashboard measures its container before mounting the grid, including when settings arrive after the first render. This avoids an initial slide from the library’s fallback width and preserves interactive resizing. Drag a widget by its title and resize it from its corner. Use the tab menu for new widgets and the widget menu to expand, edit or remove one. At widths up to 720 CSS pixels the page stacks widgets in reading order and preserves desktop coordinates. Saving writes one [workspace preference](PREFERENCES.md). Cancel returns to the saved document.

Each widget selects an accessible object, optional search and filter, and a measure, grouped chart, summary table, record fields or activity feed. Recharts renders line, vertical or horizontal bar and donut charts. Clicking a measure or legend item with a drilldown opens the exact server selection. The dashboard shares subscriptions across the active tab and periodically refreshes additional sources. Failure of an individual dataset leaves the other widgets available.

The [dashboard editor](../../mp-frontend/src/workspace/DashboardSettings.tsx) uses the [Visible fields menu](TABLES.md#rendering-the-viewport) for record lists and tables. Both sizes of a [dashboard table](../../mp-frontend/src/workspace/Dashboard.tsx) expose that same menu. Changing a field updates the current dashboard draft. Outside the editor it starts a personal draft, which the reader can save or cancel. A [drilldown](../../mp-frontend/src/workspace/Boards.tsx) keeps its selection until the dialog closes. Its query changes the requested projection and retains the original group criteria.

[Table widgets](../../mp-frontend/src/workspace/DashboardWidget.tsx) use the compact [page bar](TABLES.md#paging) with ten rows by default. A summary pages the complete set of returned groups locally. A records widget requests an exact count and one cursor window at a time. Its numbered buttons cover cached rows and the next available cursor. Direct jumps beyond that point would require reading all intervening windows. Changing the page size starts a new query at the beginning. List widgets and drilldowns retain their incremental Load more action.

The [widget schema](../../mp-frontend/src/workspace/dashboard-source.ts) holds metric alignment and text color separately from the query. A native metric defaults to centered text. The dashboard can hide the title while retaining the accessible heading and menu. Card groups control their own titles. The editor retains these settings on compatible edits.

Send `POST /analytics` per widget. Use `query.filter` or `query.filterText` and `query.search` to restrict the entire dataset. Counts and reductions operate in SQL over all active matches before pagination.

For a [current-record widget](LAYOUTS.md#card-document) supply the saved card UUID in `recordId`. The [selection](../../mp-backend/internal/postgres/presentation.go) intersects this identity with the authorized query before grouping, aggregation or pagination. The restriction participates in the cursor fingerprint and is mutually exclusive with `membersOf`. Changing the identity restarts pagination. These aggregates omit the ordinary table drilldown because a standalone record query would lose the identity constraint.

For a [stage history measure](GO_PIPELINES.md#measure-visits-across-records), choose the pipeline, operation, optional stage and visit entry period in the metric or chart editor. The dataset carries `pipelineMetric`. History charts group by visited stage. The editor keeps a previously unnamed single pipeline attached to the primary graph after adding another. Removing an explicitly selected graph or stage disables that widget. The client distinguishes missing history and incomplete coverage from a measured zero.

The [summary table](../../mp-frontend/src/workspace/DashboardSummary.tsx) is available in widgets and in the Analytics tab settings. Its ordered grouping fields and measures use one dataset. The client renders each measure with its own unit or date format, so different scales can share a row. It validates the saved selection against the current schema before querying. A missing field or unexpected result width prevents display. Selecting a row opens the server's exact drilldown.

The React analytics view shows a count for the selection or a bar for each group. A numeric measure adds its sum and average. Currency measures require a fixed currency in this view. Selecting a result requests a records page with the server's drilldown predicate. The client never reconstructs that predicate from the displayed label.

```json
{"kind":"chart","object":"Deal","query":{"filterText":"rank > 0"},"groupBy":["phase"],"measures":[{"op":"count"},{"op":"sum","field":"price"},{"op":"avg","field":"price"}]}
```

* `metric` returns one group without keys. A table can request totals separately from its row page.
* `chart` groups by one to four direct scalar attributes. Each group contains `keys` and `values` in request order. Charts scoped by `recordId` or [`membersOf`](#totals-for-a-relation-table) omit the `drilldown` query. When present, set the desired `fields` and submit that query to the object's table endpoint. It retains the original search and predicate together with the group's exact values, including nulls. More than 200 groups returns 413 to avoid displaying partial totals.
* `records` returns a `records` page, using an explicit field list and the usual row cursor.
* `activity` returns `activity.items` with time and minimal change events for currently matching active rows. Both `read` and `read_feed` must cover each card. Send the returned `nextBefore` as top-level `before` to continue backwards. Use [card history](GO_HISTORY.md) for authorized values and actor details.

Up to sixteen measures can share a query. `count` counts matching rows, or present authorized values when given a field. Other measures follow the [expression reductions](QUERY_FILTERS_GO.md#functions-and-aggregation). `sum` and `avg` take numbers, `min` and `max` also take dates and timestamps. Numeric reductions return exact decimal strings, counts return integers. Unfixed currency amounts require grouping by the corresponding currency attribute. A group key outside a row's read scope excludes the row from the chart. An inaccessible measure input contributes nothing to that measure and leaves independent counts intact. A field unavailable in every scope fails the request. The server rechecks all grants on subsequent pages and drilldowns.

The [analytics compiler](../../mp-backend/internal/postgres/presentation_analytics.go) projects each group or measure attribute once per query. A measure can reuse a group key because its read scope already restricts row membership. Other measures share the same masked input for that attribute. Each Rollup still reduces its own collection independently.

PostgreSQL can inline a projected value at each use. When a virtual input feeds multiple reductions, serves as both key and measure, or supplies both the sum and count for [exact averaging](QUERY_FILTERS_GO.md#functions-and-aggregation), the compiler materializes the filtered projection in a common table expression. This trades temporary storage for a single evaluation per matching row. Queries over stored columns or single-use virtual inputs leave the projection available for inlining.

### Totals for a relation table

For a table inside a saved card, send `membersOf` with both the `records` page and its `metric`. Identify the source card by its object, ID and current version and supply its logical relation field. The dataset's `object` selects one declared target type. When a polymorphic table switches types, restart the selection with the new type's columns and measures.

For an expanded [related-records widget](LAYOUTS.md), `POST /api/web/presentation/kanban` accepts this same `membersOf` on the board. `POST /api/web/presentation/calendar` accepts it on each source independently. The server verifies the source once per board or calendar source and restricts every lane or date range before counting and paging. The cursor includes the membership and, for manual boards, the shared order version. Reordering still affects the target’s shared board. A related board uses the counts returned with its lanes. For a column total send a `chart` dataset with the same `membersOf`, search, filter and grouping field. Each group covers the complete matching membership and omits the ordinary table drilldown. Pipeline history metrics remain outside this contract.

The related calendar uses the ordinary chronological cursor and orders loaded events for display. It cannot switch into the global planning view. Both modes listen for changes while expanded and avoid periodic background reads. A failing membership check never retries with a wider selection.

Use the [ordinary table criteria](QUERY_API_GO.md) for the page. A client that already has the card's labels can request just the matching IDs and versions in server order.

```json
{"kind":"records","object":"Item","membersOf":{"object":"Order","id":"f30bf683-20ab-407a-b45d-b220cd9852b7","version":3,"field":"items"},"query":{"fields":[],"includeAvatar":false,"includeTotal":true,"filterText":"amount > 0","sort":[{"field":"amount","desc":true}],"limit":200}}
```

The response contains `scope` and a `records` page. Each entry in `records.items` has `id`, `version` and `values`, which is empty for the projection above. `records.total` counts all matches when requested. While `records.nextCursor` is present, pass it as `query.cursor` with the same `membersOf`, criteria, projection and sort. A cursor from another relation, card, version or unrestricted query is invalid. The server checks authorization on every page.

Request `includeTotal` on the first page only. The count covers the entire selection before the cursor is applied. Sending `includeTotal: false` on continuations preserves cursor validity and avoids repeating the full count. The client keeps the first page's count, including zero, until it refreshes the selection. It discards pages with inconsistent access revisions.

Send the same filter and search for the metric. Omit the projection, ordering and pagination.

```json
{"kind":"metric","object":"Item","membersOf":{"object":"Order","id":"f30bf683-20ab-407a-b45d-b220cd9852b7","version":3,"field":"items"},"query":{"filterText":"amount > 0"},"measures":[{"op":"count"},{"op":"sum","field":"amount"}]}
```

The server checks read access to the active card, the plural field and its identity attributes, including the target type for a polymorphic field. A changed card version returns 409. Reload the card and restart the selection. Only saved membership is available. Each request uses its own snapshot, so changes to a target can invalidate both rows and totals independently of the card version.

PostgreSQL restricts the normal authorized target selection to stored members using the [relation binding](../../mp-backend/internal/postgres/records_read.go). This covers direct and inverse relations without loading a list of IDs into the browser or limiting the aggregate to the current page. Target search and filters further narrow that selection. Deleted and unreadable targets contribute nothing, even when the card shows their labels. The ordinary measure limits, field visibility and exact result types apply.

The metric response contains one group, for example `{"keys":[],"values":[2,"12.34"]}`. It omits `drilldown` because the ordinary record query cannot replay the membership constraint. The `scope` includes both source and target objects so a change to either invalidates the selection.

The [card socket](LIVE_UPDATES.md#linked-tables-on-a-saved-card) handles source and member changes. The [subscription group](../../mp-frontend/src/workspace/DatasetSubscriptions.tsx) shares journals for additional objects listed by the selection and metric, such as a rate used in a calculation. This avoids periodically fetching every loaded page of every open table. A change can still require rebuilding the cursor chain from the first page. For changes outside the four additional journals, private inputs or criteria that change with time alone, refocus or reopen the card to request a fresh snapshot.
