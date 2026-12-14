# FullCalendar Gantt

This private React package provides five scales for resource timelines and Gantt in the [MP CRM calendar](../../docs/architecture/RECORD_VIEWS.md#calendar-previews). The application supplies the task list, translations, editing callbacks and themed controls. The package imports no CRM data or network clients.

## Integration

Register `timelinePlugin` for resource rows or `ganttPlugin` for task rows. Both families use the same [view settings](../../mp-frontend/src/ui/calendar/calendar-layouts.tsx). Each step sets its slot and snap durations, slot width and a buffered visible range. The [viewport controller](../../mp-frontend/src/ui/calendar/useTimelineViewport.tsx) supplies `mpTimeline` with a centre date, the number of visible slots and an `onScroll(date, rebase)` callback. Scheduler divides the time pane width by `visibleSlots` after measuring the frozen columns. The [gesture handlers](../../mp-frontend/src/ui/calendar/timeline-gestures.ts) coalesce wheel and header movement once per frame. The [scale model](../../mp-frontend/src/ui/calendar/timeline-scale.ts) converts fractions of a viewport to elapsed hours or local calendar intervals. Anchoring the same date on both scales preserves the pointer position across unequal months. Keep the centre reference stable during normal scroll. A new date reference requests an explicit scroll. Rebase the buffered range on the reported date near either edge. The Scheduler preserves the fractional pixel remainder across changes of scale.

The viewport reserves extra slots for the gesture preview. The [Scheduler patch](patches/react-scheduler-7.1.5.patch) exposes both time canvases. Their CSS variables update positions and widths in the mounted window while keeping text at native size. The same frame supplies the planning layer with a scale factor for date coordinates only. All other distances, including port radii, arrowheads and routing clearances, stay in CSS pixels. Reduced motion skips wheel easing.

For Gantt, import `@mp-crm/fullcalendar-gantt/styles.css` and spread `ganttOptions(config)` into the Calendar options. The [Storybook example](../../mp-frontend/src/ui/calendar/GanttPreview.tsx) demonstrates the contract. Build the Scheduler rows with `taskRows` when the hierarchy or translations change. It validates unique IDs, parent references and the four-level limit before rendering. Roots and nested tasks have the same scheduling fields. Use the same ID for each task, resource and event. Keep timed bars on their own row with positive duration. Supply milestones only in `config.tasks` with equal start and end. The regular event parser would give them a default duration. Milestones share the event corner radius and extend half a CSS pixel beyond each vertical edge of the bar for optical alignment. Both timelines set `eventMinWidth` to zero so a short event follows the same projection as its endpoints throughout zoom. Use the Gantt row to navigate to tasks too short to target on coarse scales.

The [Scheduler patch](patches/react-scheduler-7.1.5.patch) indexes projected event spans per lane and scale. Scrolling clips the sorted spans to the horizontal window, using prefix maxima to include long events starting outside it. Both timelines retain partial days on coarse scales. The standard calendar views do not opt in.

An optional hook in the scrolling resource canvas supplies [PlanningLayer](src/PlanningLayer.tsx) with native offsets, the mounted rows, drag and resize previews, and a time axis relative to the same horizontal clip. The layer indexes dependencies by task and projects neighbours of visible ports to keep connections to offscreen rows. Collapsed descendants have no row offset. Pointer coordinates use the canvas origin. No event DOM measurements or external synchronized scroll container are required.

## Maintenance and attribution

FullCalendar React Scheduler 7.1.5, copyright 2026 Adam Shaw. MP CRM contributors modified the timeline projection and resource rendering on 2026-12-14 under the [GNU Affero General Public License v3](../../LICENSE). See [FullCalendar licensing](https://fullcalendar.io/license#agplv3-open-source) and the [pinned upstream source](https://github.com/fullcalendar/fullcalendar-workspace/tree/v7.1.5/premium/packages/preact-scheduler/src). The project distributes its modifications as a version-specific patch with the [pnpm workspace configuration](../../mp-frontend/pnpm-workspace.yaml) and [lockfile](../../mp-frontend/pnpm-lock.yaml).

When upgrading FullCalendar, review the resource layout and timeline projection together. The compiled chunk filenames and internal interfaces may change. Rebase the patch against the new package, update the exact dependency and peer versions, regenerate the lockfile and restart Vite. Verify installation with the frozen lockfile. Run the calendar checks in `mp-frontend/`.

```sh
pnpm typecheck
pnpm test src/ui/calendar/
pnpm test:e2e e2e/calendar-views.spec.ts
```
