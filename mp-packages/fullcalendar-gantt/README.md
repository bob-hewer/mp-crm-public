# FullCalendar Gantt

This private React package provides five scales for resource timelines and Gantt in the [MP CRM calendar](../../docs/architecture/RECORD_VIEWS.md#calendar-previews). The application supplies the task list, translations, editing callbacks and themed controls. The package imports no CRM data or network clients.

## Timeline viewport

Register `timelinePlugin` for the base resource timeline. Register `ganttPlugin` for the task tree and for resource timelines using the shared `assignmentOptions` drag handler. Both use the same [view settings](../../mp-frontend/src/ui/calendar/calendar-layouts.tsx). The [viewport controller](../../mp-frontend/src/ui/calendar/useTimelineViewport.tsx) passes `center`, `visibleSlots`, `overscan` and `onScroll(date, rebase)` through `mpTimeline`. Scheduler divides the time pane width by the number of visible slots after measuring the frozen columns. Keep the centre reference stable during normal scroll. A new date reference requests an explicit scroll. Rebase the buffered date range on the reported date near either edge.

The [Scheduler patch](patches/react-scheduler-7.1.5.patch) measures the remaining buffer in pixels across both header rows and the time grid. Their shared window advances when any row runs low. The remaining reserve follows the most recent scroll distance, up to half of the buffer. A jump past the mounted cells forces a synchronous refill. The patch also indexes projected event spans per lane and scale. Prefix maxima keep long events visible even when their starts lie outside the window. Both timelines retain partial days on coarse scales and use `eventMinWidth: 0` so endpoints follow the grid even below one pixel.

With explicit header formats, the grid profile depends on the date range, locale and slot settings. Changes to the viewport or task callbacks reuse it. The upper tier merges matching headings. The bottom tier formats only mounted cells, preserving the exact instant for repeated hours. Empty vertical spacers have a fixed width so resizing a lane does not trigger a new height measurement.

The [gesture handlers](../../mp-frontend/src/ui/calendar/timeline-gestures.ts) combine pointer or wheel input once per animation frame. During a header drag, the controller reuses the mounted cells until the grid step changes, the gesture needs more buffer or the pointer is released. Wheel bursts share the same projection. If a zoom-out would expose unmounted slots, the controller first fits the larger window and animates from the previous visual scale around the pointer. Reduced motion skips wheel easing. The [scale model](../../mp-frontend/src/ui/calendar/timeline-scale.ts) anchors the same instant across changes between elapsed hours and local calendar intervals, including unequal months.

Both canvases use the same scale and offset for time coordinates. Text, ports, arrowheads and routing clearances stay in CSS pixels. The `TimelineScale` context provides a stable subscription. Only the planning layer reads frame updates. Changing a free link endpoint reuses the existing routes until a row, obstacle or projection changes.

## Gantt integration

Import `@mp-crm/fullcalendar-gantt/styles.css` and spread `ganttOptions(config)` into the Calendar options. The [Storybook example](../../mp-frontend/src/ui/calendar/GanttPreview.tsx) supplies the [configuration](src/model.ts), task cells, labels and controls. Build Scheduler resources with `taskRows` when the hierarchy or translations change. It validates unique IDs, parent references and the four-level limit. Use the same ID for each task, resource and event. Send only positive intervals as events. Keep milestones in `config.tasks` with equal start and end because the regular event parser would give them a default duration.

Milestones share the event corner radius and extend half a CSS pixel above and below the bar for optical alignment. The patch gives [PlanningLayer](src/PlanningLayer.tsx) the mounted rows, row offsets and a time axis relative to the horizontal clip. The layer projects neighbours of visible ports to keep connections to offscreen rows. Collapsed descendants have no row offset but remain in the schedule.

Disable native event editing for Gantt. FullCalendar would reject a zero-length resize before the application could convert it to a milestone. The [task drag handler](src/useTaskDrag.ts) reads the original interval, the fixed endpoint and the current time projection. It uses the event and grip classes from the shared view settings to distinguish moves from resizes. The separate studio booking timeline keeps native editing.

## Scheduling contract

Use [`createSchedule(tasks)`](src/schedule.ts) once per immutable project snapshot, including folded branches. The planner indexes the hierarchy and dependencies and returns a function that accepts a `ScheduleEdit` and either `false` for manual mode or the current `TimeAxis.snapDuration` for automatic scheduling. Each proposal starts from that snapshot. Repeated requests for the same snap reuse the last result. Unchanged rows retain object identity. A rejected proposal returns `null`.

- Store the current snap received from `onSnapChange` for the local planner. Set `autoSchedule` to the mode used by `plan(edit)`. Supply the task ID, start, end and optionally a changed deadline. The [planning rules](../../docs/architecture/RECORD_VIEWS.md#gantt-planning) apply to timed tasks in the supplied graph.
- During a drag, the layer hides the affected bars and uses `renderBar` for their projected replacements. A proposal must retain row order and link topology so the layer can reuse the task index while dragging. The optional `onPreview` receives changed rows and the full proposal. An empty change list without a proposal clears the preview. Keep the tree event source stable during the gesture.
- On release, `onEdit` applies the complete accepted proposal and reports success. Use `canConnect` to check a new edge for cycles. For `onToggleDependency`, calculate from the proposed links before replacing any rows. Pass `null` as the edit and the current snap as the mode to reconcile a changed graph or enable automatic scheduling.

## Linked task and assignee panes

Use `ganttPlugin` for both panes. The [assignment timeline](../../mp-frontend/src/ui/calendar/AssignmentTimeline.tsx) supplies `assignmentOptions(config)`, independent resource rows keyed by assignee and positive-duration events keyed by task ID. Set `data-task-id` on editable tasks in `eventDidMount`. Give fixed bookings from other lists distinct event IDs, mark them with `data-reserved` and omit resize handles. Disable native event editing in this mode. Scheduler measures the taller of the resource label and the event stack. The label reserves one bar and its margins per permitted simultaneous task, plus the two lane spacers. Scheduler handles stacking and virtualization. [ResourceDragLayer](src/ResourceDragLayer.tsx) uses the same clipped axis, snap and pointer handler as the tree. Each `TaskEdit` distinguishes a move, edge resize or deadline change. Only moving a bar between lanes changes its assignee.

Resource drags preserve the original interval until horizontal travel exceeds half a snap plus a margin. The margin is the smaller of 10 CSS pixels and 35% of the snap width, keeping the neighbouring snap reachable at any scale. On return, recapture uses 60% of the margin to prevent oscillation. The offset includes scrolling and stays relative to the original instant.

Create one [timeline link](../../mp-frontend/src/ui/calendar/useTimelineViewport.tsx) outside both collapsible panes. Use equal frozen widths and identical scale settings. The link mirrors horizontal scroll, shares animation frames and retains the latest scale and centre for a remounted pane. During a resource drag pass the proposed plan to `GanttConfig.externalPreview`. During either gesture feed the positive intervals of the proposed plan to the resource pane. The original task array and drag callbacks stay stable until commit.

Wrap the task snapshot with [`createCapacitySchedule(tasks, limits, reservations, hours)`](src/capacity.ts) and call the result with `(edit, auto, snap)`. Supply positive integer concurrency limits keyed by assignee. An omitted limit leaves that assignee unconstrained. The optional `reservations` array supplies fixed intervals keyed by assignee. They take up space during every candidate check, including changes to successors. Only the local tasks are returned. The optional `hours` map uses assignee keys and weekly `WorkingHours` in local time. Each shift specifies Scheduler weekdays (Sunday 0) and start and exclusive end minutes from midnight. Split overnight shifts at midnight. The planner uses `canPlaceDuring` on changed intervals. `allowOvertime` defaults to false and bypasses the shift check only when explicitly enabled. [Workload](src/workload.ts) uses half-open intervals over the complete snapshot. The planner searches saturated interval boundaries instead of walking screen pixels or individual ticks. See [paired planning behaviour](../../docs/architecture/RECORD_VIEWS.md#gantt-and-resources).

## Maintenance and attribution

FullCalendar React Scheduler 7.1.5, copyright 2026 Adam Shaw. MP CRM contributors modified the timeline projection and resource rendering on 2026-12-14 under the [GNU Affero General Public License v3](../../LICENSE). See [FullCalendar licensing](https://fullcalendar.io/license#agplv3-open-source) and the [pinned upstream source](https://github.com/fullcalendar/fullcalendar-workspace/tree/v7.1.5/premium/packages/preact-scheduler/src). The project distributes its modifications as a version-specific patch with the [pnpm workspace configuration](../../mp-frontend/pnpm-workspace.yaml) and [lockfile](../../mp-frontend/pnpm-lock.yaml).

When upgrading FullCalendar, review the resource layout and timeline projection together. The compiled chunk filenames and internal interfaces may change. Rebase the patch against the new package, update the exact dependency and peer versions, regenerate the lockfile and restart Vite. Verify installation with the frozen lockfile. Run the calendar checks in `mp-frontend/`.

```sh
pnpm typecheck
pnpm test src/ui/calendar/
pnpm test:e2e e2e/calendar-views.spec.ts
```
