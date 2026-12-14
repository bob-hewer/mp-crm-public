# FullCalendar Gantt

This private React package supplies four Gantt views to the [MP CRM calendar](../../docs/architecture/RECORD_VIEWS.md#calendar-previews). The application supplies the task list, translations, editing callbacks and themed controls. The package imports no CRM data or network clients.

## Integration

Register `ganttPlugin`, import `@mp-crm/fullcalendar-gantt/styles.css` and spread `ganttOptions(config)` into the Calendar options. The [Storybook example](../../mp-frontend/src/ui/calendar/GanttPreview.tsx) demonstrates the contract.

Each visible row identifies one task. Use its ID for the resource and the event. Give timed bars positive duration and keep them on their own row. Supply milestones only in `config.tasks` with equal start and end. Passing them to the regular event parser would give them a default duration. The independent deadline is projected from the actual timestamp, including when a short task has been stretched to its minimum clickable width.

The [Scheduler patch](patches/react-scheduler-7.1.5.patch) adds an optional render hook to the scrolling resource canvas. It supplies the current mounted row positions and the native projection and snapping functions relative to the same horizontal clip. Gantt keeps partial days on whole-day scales. The standard calendar views do not opt in. [PlanningLayer](src/PlanningLayer.tsx) renders a connection only when both ports are available. Pointer coordinates use the canvas origin. No event DOM measurements or external synchronized scroll container are required.

## Maintenance and attribution

FullCalendar React Scheduler 7.1.5, copyright 2026 Adam Shaw. MP CRM contributors modified the timeline projection and resource rendering on 2026-12-14 under the [GNU Affero General Public License v3](../../LICENSE). See [FullCalendar licensing](https://fullcalendar.io/license#agplv3-open-source) and the [pinned upstream source](https://github.com/fullcalendar/fullcalendar-workspace/tree/v7.1.5/premium/packages/preact-scheduler/src). The project distributes its modifications as a version-specific patch with the [pnpm workspace configuration](../../mp-frontend/pnpm-workspace.yaml) and [lockfile](../../mp-frontend/pnpm-lock.yaml).

When upgrading FullCalendar, review the resource layout and timeline projection together. The compiled chunk filenames and internal interfaces may change. Rebase the patch against the new package, update the exact dependency and peer versions, regenerate the lockfile and restart Vite. Verify installation with the frozen lockfile. Run the calendar checks in `mp-frontend/`.

```sh
pnpm typecheck
pnpm test src/ui/calendar/
pnpm test:e2e e2e/calendar-views.spec.ts
```
