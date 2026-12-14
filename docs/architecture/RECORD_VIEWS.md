# Record Views

A [saved view](QUERY_API_GO.md#saved-views) is a reusable definition for one object. It can supply a typed filter, order and column settings. A view stores no rows, active draft, authorization decision or continuation position. A [layout](LAYOUTS.md) instead describes the controls a renderer needs for an editor.

The authenticated application has no view manager yet. The [Records stories](CLIENT_RUNTIME.md#record-views-and-feedback) exercise table, list, kanban and gallery components with local data. Flat, grouped and hierarchical rows belong to the list component.

Dragging a row, card, tab, booking or milestone keeps the default arrow cursor. In resource timelines, a single uninterrupted lane represents each resource. Its height reserves space for concurrent bookings. Resizing, drawing dependencies and panning the timeline retain their own cursors.

## Workspace preview

The [Storybook workspace](NAVIGATION.md#storybook-workspace) starts with Table, List, Kanban and Calendar for each object and sample user. Drag a tab to reorder it or press Shift + Left or Right Arrow while it has keyboard focus. The active view stays selected. The plus button stays at the end and creates a new view. The active tab exposes its settings on hover, keyboard focus or touch. The editor saves a name, layout, text filter and one sort field and direction. Lists use the shared one- or two-line row layout and can group by stage or owner. The built-in List tab starts with hierarchy enabled in Tasks and disabled in CRM. The tab settings let users change this choice in either layout and keep their saved preference. Children in a different group appear at the root of their group. Task lists can show how many children are complete. Kanban uses one of those groups for its lanes. Rows and cards open the same record across layouts. The list and kanban use the same drag controls as the Records stories. Dropping between groups updates the sample stage or owner across views. Empty board lanes remain available. Manual order belongs to the viewer and tab. A drag overrides the saved sort locally until a new sort is chosen or the preview reloads. Orders and sample edits stay in memory.

The [workspace calendar](../../mp-frontend/src/ui/shell/ShellCalendar.tsx) starts at the current month. Four grouped buttons switch between month, week, day and a monthly schedule. Exactly one stays selected. Arrows step by the selected period. Drag events in the grid or between visible dates in the schedule. The time grid snaps to five minutes. Drag either edge to resize an interval. The local sample record retains the updated dates across view changes until the preview reloads.

[Shell view state](../../mp-frontend/src/ui/shell/shell-views.ts) stores definitions, tab order and the last tab per user and object under `mp-crm.storybook.views.v1` on the preview origin. When storage is unavailable, state lasts for the mounted story. A table header updates the owner's saved sort. A recipient can temporarily re-sort or save a personal copy. Selecting a column sort clears that recipient's manual order for the same tab, including an order set before the owner switched the view from list to table. Other viewers keep their own order. Use the account menu to switch between the three example users. Owners can share a personal view with selected peers. Only the example administrator can create a shared view for everyone.

These examples simulate visibility within one browser. The [saved view API](QUERY_API_GO.md#saved-views) supports personal and administrator-managed shared scopes. A future integration needs a contract for individual recipients, presentation kind and grouping, plus a translation from the preview's text match to an object filter. Keep test identities and browser-only definitions out of authenticated requests.

## Calendar previews

The [calendar stories](../../mp-frontend/src/ui/calendar/Calendar.stories.tsx) use the workspace calendar with a separate period selector. When several layouts fit the period, a second group switches between them. The standard calendar offers a day grid and a schedule for day, week, month and year, an hourly grid for day and week, and a year arranged by month. Adjacent events within each schedule day have the same vertical gap as stacked events in the day grid. Timed event columns use equal side insets in both the standard and resource calendars.

The resource calendar places rooms in columns and supports both grids for day and week plus a monthly grid. The resource timeline arranges rooms, people and equipment in rows. Both the resource timeline and Gantt use hour, day, week, month and year as grid steps. Horizontal scrolling moves through a virtual window that shifts near either edge. All five steps use a two-row time header. At year scale, the upper row shows the range of year labels whose centres lie in the viewport. It follows horizontal scrolling one year at a time. Today centres the current time. The arrows move one step.

Drag the divider beside the row labels to resize the frozen columns. Gantt, the studio timeline and the paired view share one percentage per preview user. The default is 38% and the range is 10% to 80%. Both dividers move together. On release the preview stores the percentage in the browser. Account settings on the server are outside this preview.

Drag a row by its frozen cells to change the order. The [row controls](../../mp-frontend/src/ui/calendar/TimelineRows.tsx) use the same [insertion and nesting rules as the record list](CLIENT_RUNTIME.md#record-views-and-feedback). The row divider belongs to the row above it. Resources can move only within their category. Reordering a resource moves its whole lane and preserves assignments and times. Escape cancels the preview. Manual order lasts until the story reloads.

Both [resource timelines](../../mp-frontend/src/ui/calendar/AssignmentTimeline.tsx) group the supplied resources by stable category ID. Each category provides its own display name. The [sample catalog](../../mp-frontend/src/ui/calendar/sample-resources.ts) supplies three categories. Expand or collapse a category by its heading. Use Categories to hide individual categories including their headings, hide all or show all. The filter remains available when the last category is hidden. Visibility and row order survive folding the resource pane during the preview. Hidden rows still participate in planning.

Zoom is continuous from 24 hours to five years. Grid and snap units follow the available cell width. Slightly different thresholds in each direction keep the unit stable near a boundary. The buttons name the visible range. Day shows 24 hours, Week shows seven days, Month shows exactly four weeks, Year shows twelve months and 5 years shows five annual cells. Each preset keeps the current midpoint. Pressing the active button restores its preset.

- Over the event grid, hold Ctrl and roll up to zoom in or down to zoom out around the instant under the pointer.
- Drag either row of the time header horizontally to pan. Drag up to zoom out or down to zoom in. Diagonal drags keep the grabbed instant under the pointer until release.
- Hold the middle mouse button over the event grid to pan on both axes. Both panes scroll vertically together with one floating thumb on the right. Ordinary scrolling remains available.

Labels keep their size and follow their cells or bars. As the available space narrows, the header shortens dates and skips some hour labels. Resizable bars show a handle on each editable edge. Hover highlights that edge alone. Drag either edge to adjust the corresponding end of the interval. The middle of the bar moves the whole event. The snapped displacement applies to the original interval even when one or both ends lie outside the rendered window. The preview and the drop use the same proposed dates. Event widths remain proportional to duration, so short events can disappear at year scale.

When moving a bar on either resource timeline, small horizontal movements keep its exact original time. Returning to that time snaps the bar back, even for an event shorter than one grid cell. This leaves room for vertical movement between lanes. Edge resizing and moves in the task tree use the normal snap. Capacity and scheduling constraints still apply.

The sample task's own colour takes priority. A task without a colour inherits its board colour. Both panes use this colour during preview and after reassignment. The dot next to the resource name keeps the resource colour.

Click a booking to inspect its room and interval. A drag updates the time and assigned room together. End dates are exclusive, so the details show the last occupied day of an all-day booking. Each story keeps its own edits in memory across period, theme and language changes. Reloading the story restores the samples.

### ResizeObserver diagnostics

Chromium can report `ResizeObserver loop completed with undelivered notifications.` during [calendar preview checks](../../mp-frontend/e2e/calendar-views.spec.ts). The browser [defers some resize notifications to the next paint](https://developer.mozilla.org/en-US/docs/Web/API/ResizeObserver#observation_errors) when layout changes again during notification delivery.

FullCalendar and the [floating scrollbars](../../mp-frontend/src/ui/overlay-scroll.ts) both observe element sizes. The message alone identifies neither the callback responsible nor the cause of pauses during timeline zoom. To investigate, record a browser performance trace while zooming with Ctrl and the wheel or dragging the time header vertically. Compare the timing of resize callbacks, repeated layout work and missed frames.

### Gantt planning

The [Gantt preview](../../mp-frontend/src/ui/calendar/GanttPreview.tsx) uses the [local Scheduler extension](../../mp-packages/fullcalendar-gantt/README.md). Each row is a task, including the roots of the four-level hierarchy. The left columns show its name, assignee and finish time. Click a cell or the empty part of its lane to centre the task. Click the bar or milestone to inspect it. The chevron folds the branch. With the name focused, Left and Right Arrow collapse and expand the branch, and Enter centres the task.

Drop beside a task to place the moving branch at the same level. Hold anywhere on an eligible task row to nest under it. Drop beside a root to move a branch back to the top level. The whole branch must fit within four levels, including folded descendants. The preview rejects cycles through the hierarchy or task dependencies. With automatic planning enabled, a parent change must also fit the schedule and available capacity before the order and dates can change together.

Shrink a bar from either side to zero duration to create a milestone at the fixed endpoint. Its diamond stays connected to the same tasks. Converting a bar to a milestone clears its own deadline. Drag the diamond to change its time. The red line marks the deadline. Drag it or use Left and Right Arrow while it has focus. It stops at the task finish. The grey area shows the time left until the deadline. When moving a bar against its deadline, the whole interval stops there and keeps its duration.

Drag between a finish port and a start port or activate both with the keyboard. The nearby target highlights while dragging. The preview rejects cycles, including those through the hierarchy. Using the same pair again removes the dependency. Select an arrow to reveal its remove button or press Delete on a focused arrow. Links take the shorter route around intervening bars and prefer the left side on ties. They continue to the edge for tasks outside the viewport. Folding a branch hides its internal rows and their arrows.

**Auto-scheduling** is off by default. Moving or resizing a task in manual mode respects its own deadline. Linked tasks may overlap and keep their links. Parents and children can move independently.

Turning on auto-scheduling reconciles the whole project, including folded branches. Adding a link or changing an interval recalculates the affected dates.

- A successor cannot start before the latest finish of its predecessors. The schedule uses any existing gap first. An earlier finish leaves the successor in place.
- A delayed successor keeps its duration where possible. Its own deadline and those of its ancestors limit its finish. Automatic shortening stops at one snap of the active grid (half an hour, one day, one week, one calendar month or one calendar year). A task already shorter than a snap keeps its duration. Changing the scale alone never changes dates. Only an explicit resize can turn a bar into a milestone.
- A parent expands to contain its children's scheduled dates. Dragging a start past a predecessor only affects the parent if the resulting interval extends beyond the parent. If you drag the parent's start past its earliest child, the subtree shifts forward until the two starts coincide. Moving the parent's finish earlier clips overlapping children. An interval wholly beyond the new end takes the parent's available interval. A milestone beyond that end moves to the end and remains a point.

Bars, milestones, links and finish times preview the proposed schedule during the drag. If the next snap would violate the minimum duration, the drag stops at the last feasible snap. Reverse the drag to restore earlier positions or press Escape to cancel. Release to apply all changes together. An impossible plan leaves the previous schedule and mode intact.

### Gantt and resources

The [paired Storybook view](http://localhost:6006/?path=/story/calendar--planning) shows one local project twice. The upper pane uses the task hierarchy. The lower pane shows each interval on all its assigned resource lanes. The sample project uses local resources. Only the first expanded pane shows the shared toolbar, column headings and time scale. When both panes are open, the first visible category starts directly below the resource controls. With resources collapsed, Gantt ends at the last visible task or scrolls internally if the available height is smaller. Date navigation, zoom and horizontal scrolling stay aligned. Each pane scrolls vertically on its own.

Moving or resizing a task in either pane previews the entire proposed schedule in both. A booking can use a room, a person and equipment simultaneously. Moving or resizing in time changes the same interval on every lane. Dragging between resources of one category replaces only the grabbed resource. A new person changes the task assignee. Releasing over another category or its heading cancels the move. Releasing the pointer applies time and assignment together. Escape cancels the gesture. Milestones still participate in dependencies but have no resource bar or workload. Scheduler stacks overlapping intervals within each lane.

The standalone timeline and the resource pane share the same [resource timeline](../../mp-frontend/src/ui/calendar/AssignmentTimeline.tsx) and capacity planner. Each allowed simultaneous task reserves one track even when the lane is empty. Events take the first free track from the top. A single event always occupies the top track. Dropping a task or changing the visible dates keeps the other rows in place. Assigned parent tasks and collapsed descendants count. A task ending as another begins frees its place immediately. The sample uses limits of one or two. Both manual and automatic planning respect these limits even when the resource pane is collapsed.

The resource pane can also show fixed bookings from other lists sharing that limit. They use a lighter fill and have no editing handles. They consume the same slots as local assignments but stay outside the task tree and its dependency graph. Include them in the capacity snapshot even when they fall beyond the visible dates.

Both resource timelines use FullCalendar’s per-resource business hours. Diagonal hatching spans the entire lane outside each sample shift. Hour cells show nights and days off. Day cells show only whole days off. Coarser cells omit the weekly pattern. The studio calendar and both resource timelines check the actual weekly shifts in local time at every scale. For each assigned resource, a changed interval must overlap at least one of its shifts for a positive duration. For a shift ending at 18:00, a booking from 17:00 to 19:00 qualifies. One starting at 18:00 needs a later shift. Resources without shifts are always open.

The shared planner applies this rule to moves, resizes, reassignment, automatically shifted tasks and alternative free intervals. A milestone needs no shift. Unchanged bookings keep their original times. The preview has no overtime control or overtime accounting. Its partial-overlap rule is local to Storybook. The server validates reservations separately under the [resource contract](GO_RESOURCES.md).

When a proposed move exceeds the concurrency limit, the [capacity planner](../../mp-packages/fullcalendar-gantt/src/capacity.ts) looks for the nearest interval free on all assigned resources that preserves duration. Equal distances favour the earlier interval. A shorter gap between scheduling constraints must span at least one snap. Resizing stops the moving edge at a busy interval. The planner checks each candidate against the entire resulting schedule, including changes to successors. If no proposal fits, the project keeps its previous state. The preview checks the local project and the supplied fixed bookings.

These edits stay in Storybook. The preview does not call the [Go task commands](GO_TASKS.md#preview-and-commit), which validate the submitted schedule, including dependencies, permissions and reservations.

## Applying a view

1. Fetch `GET /records/{object}/views` under the browser or integration prefix. The response lists the views available to this actor, creation capabilities and independently versioned personal preferences.
2. Apply the chosen definition to a new [object query](QUERY_API_GO.md#query-one-object) or [live table query](TABLES.md#reading-a-table). Pass the filter and sort terms. Build `fields` from the logical keys needed by this surface. Column width, pinning and visibility belong to the renderer. A saved view ID is not a query or a record selection token.
3. Keep transient search text, related display paths and page position with the request. Start a new traversal after changing the selection or ordering. Use [record selections](RECORDS.md#selecting-and-changing-multiple-records) when acting on all matches.
4. To change only favorites or the default, update the preferences using their own version. To replace a definition, submit the complete definition and its version. A conflict requires a fresh read.

The [access checker](../../mp-backend/internal/postgres/views_access.go) validates the entire saved description, including columns marked hidden and literal references in filters. It can withhold a view after permissions, metadata or the referenced records change. Avoid silently dropping a failed condition and loading a wider result. The [repository tests](../../mp-backend/internal/postgres/views_test.go) cover scope, visibility and concurrent replacement.

## Other projections

Use [presentation queries](GO_PRESENTATION.md) for board columns, calendar sources and dashboard datasets. They share the record query language with tables and return a scope for invalidation. The endpoints have their own request shapes and limits. [Pipeline transitions](GO_PIPELINES.md#read-and-transition-a-card) control moves between pipeline stages. Read [row capabilities](QUERY_API_GO.md#object-catalog-and-row-actions) for controls and apply the appropriate versioned command for each edit.
