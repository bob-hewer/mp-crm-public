# Record Views

A [saved view](QUERY_API_GO.md#saved-views) is a reusable definition for one object. It can supply a typed filter, order and column settings. A view stores no rows, active draft, authorization decision or continuation position. A [layout](LAYOUTS.md) instead describes the controls a renderer needs for an editor.

The authenticated application has no view manager yet. The [Records stories](CLIENT_RUNTIME.md#record-views-and-feedback) exercise table, list, kanban and gallery components with local data. Flat, grouped and hierarchical rows belong to the list component.

## Workspace preview

The [Storybook workspace](NAVIGATION.md#storybook-workspace) starts with Table, List, Kanban and Calendar for each object and sample user. Drag a tab to reorder it or press Shift + Left or Right Arrow while it has keyboard focus. The active view stays selected. The plus button stays at the end and creates a new view. The active tab exposes its settings on hover, keyboard focus or touch. The editor saves a name, layout, text filter and one sort field and direction. Lists use the shared one- or two-line row layout and can group by stage or owner. Enable hierarchy in the tab settings to show branches and direct child counts in either layout. Children in a different group appear at the root of their group. Task lists can show how many children are complete. Kanban uses one of those groups for its lanes. Rows and cards open the same record across layouts. The list and kanban use the same drag controls as the Records stories. Dropping between groups updates the sample stage or owner across views. Empty board lanes remain available. Manual order belongs to the viewer and tab. A drag overrides the saved sort locally until a new sort is chosen or the preview reloads. Orders and sample edits stay in memory.

The [workspace calendar](../../mp-frontend/src/ui/shell/ShellCalendar.tsx) starts at the current month. Four grouped buttons switch between month, week, day and a monthly schedule. Exactly one stays selected. Arrows step by the selected period. Drag events in the grid or between visible dates in the schedule. The time grid snaps to five minutes. Drag either edge to resize an interval. The local sample record retains the updated dates across view changes until the preview reloads.

[Shell view state](../../mp-frontend/src/ui/shell/shell-views.ts) stores definitions, tab order and the last tab per user and object under `mp-crm.storybook.views.v1` on the preview origin. When storage is unavailable, state lasts for the mounted story. A table header updates the owner's saved sort. A recipient can temporarily re-sort or save a personal copy. Use the account menu to switch between the three example users. Owners can share a personal view with selected peers. Only the example administrator can create a shared view for everyone.

These examples simulate visibility within one browser. The [saved view API](QUERY_API_GO.md#saved-views) supports personal and administrator-managed shared scopes. A future integration needs a contract for individual recipients, presentation kind and grouping, plus a translation from the preview's text match to an object filter. Keep test identities and browser-only definitions out of authenticated requests.

## Calendar previews

The [calendar stories](../../mp-frontend/src/ui/calendar/Calendar.stories.tsx) use the workspace calendar with a separate period selector. When several layouts fit the period, a second group switches between them. The standard calendar offers a day grid and a schedule for day, week, month and year, an hourly grid for day and week, and a year arranged by month.

The resource calendar places rooms in columns and supports both grids for day and week plus a monthly grid. The resource timeline places rooms in rows. Both the resource timeline and Gantt use hour, day, week, month and year as grid steps. Horizontal scrolling moves through a virtual window that shifts near either edge. All five steps use a two-row time header. At year scale, the upper row shows the range of year labels whose centres lie in the viewport. It follows horizontal scrolling one year at a time. Today centres the current time. The arrows move one step.

Zoom is continuous from 24 hours to five years. Grid and snap units follow the available cell width. Slightly different thresholds in each direction keep the unit stable near a boundary. The five buttons centre presets of 24 hours, seven days, eight weeks, twelve months and five years on the current midpoint. Pressing the active button restores its preset.

- Over the event grid, hold Ctrl and roll up to zoom in or down to zoom out around the instant under the pointer.
- Drag either row of the time header horizontally to pan. Drag up to zoom out or down to zoom in. Diagonal drags keep the grabbed instant under the pointer until release.
- Hold the middle mouse button over the event grid to pan on both axes. Both panes scroll vertically together with one floating thumb on the right. Ordinary scrolling remains available.

Labels keep their size and follow their cells or bars. Resizable bars show a handle on each editable edge. Hover highlights that edge alone. Drag either edge to adjust the corresponding end of the interval. The middle of the bar moves the whole event. Event widths remain proportional to duration, so short events can disappear at year scale.

Click a booking to inspect its room and interval. A drag updates the time and assigned room together. End dates are exclusive, so the details show the last occupied day of an all-day booking. Each story keeps its own edits in memory across period, theme and language changes. Reloading the story restores the samples.

The [Gantt preview](../../mp-frontend/src/ui/calendar/GanttPreview.tsx) uses the [local Scheduler extension](../../mp-packages/fullcalendar-gantt/README.md). Each row is a task, including the roots of the four-level hierarchy. The left columns show its name, assignee and finish time. Click a cell or the empty part of its lane to centre the task. Click the bar or milestone to inspect it. The chevron folds the branch. With the name focused, Left and Right Arrow collapse and expand the branch, and Enter centres the task.

Drag or resize a task bar to change its own interval. Parent and child dates are independent. A rounded diamond represents a milestone with zero duration. It shares the task fill intensity in both themes. Drag it to change its time. The red line marks the independent deadline. Drag that line to change the deadline without moving the task. It cannot precede the finish. Gray fill runs beneath the bar and shows the remaining time to the right of it.

Drag from a finish port to a start port or activate both with the keyboard. The nearby target highlights while dragging. The preview updates the ports and dependencies throughout a move. Links follow the shorter route around intervening bars and prefer the left side when distances are equal. An arrow continues to the edge when the other task scrolls out of view. Folding a branch hides links to its hidden tasks. Using the same pair again removes the dependency. Select an arrow to highlight it and reveal its remove button. Delete removes a focused arrow. Escape cancels the pending selection. The example checks the project for finish-to-start order, cycles and deadlines. It does not reschedule successors automatically or send changes to the [task commands](GO_TASKS.md#preview-and-commit).

## Applying a view

1. Fetch `GET /records/{object}/views` under the browser or integration prefix. The response lists the views available to this actor, creation capabilities and independently versioned personal preferences.
2. Apply the chosen definition to a new [object query](QUERY_API_GO.md#query-one-object) or [live table query](TABLES.md#reading-a-table). Pass the filter and sort terms. Build `fields` from the logical keys needed by this surface. Column width, pinning and visibility belong to the renderer. A saved view ID is not a query or a record selection token.
3. Keep transient search text, related display paths and page position with the request. Start a new traversal after changing the selection or ordering. Use [record selections](RECORDS.md#selecting-and-changing-multiple-records) when acting on all matches.
4. To change only favorites or the default, update the preferences using their own version. To replace a definition, submit the complete definition and its version. A conflict requires a fresh read.

The [access checker](../../mp-backend/internal/postgres/views_access.go) validates the entire saved description, including columns marked hidden and literal references in filters. It can withhold a view after permissions, metadata or the referenced records change. Avoid silently dropping a failed condition and loading a wider result. The [repository tests](../../mp-backend/internal/postgres/views_test.go) cover scope, visibility and concurrent replacement.

## Other projections

Use [presentation queries](GO_PRESENTATION.md) for board columns, calendar sources and dashboard datasets. They share the record query language with tables and return a scope for invalidation. The endpoints have their own request shapes and limits. [Pipeline transitions](GO_PIPELINES.md#read-and-transition-a-card) control moves between pipeline stages. Read [row capabilities](QUERY_API_GO.md#object-catalog-and-row-actions) for controls and apply the appropriate versioned command for each edit.
