# MP CRM React client

The [application](src/App.tsx) connects to Go for account setup, invitation registration, sign-in, profile display, sign-out and language and theme preferences. Sign-in opens the [workspace](src/workspace/Workspace.tsx) directly. Object tables and saved cards bind the [live record components](../docs/architecture/CLIENT_RUNTIME.md#live-records-in-react) to the current session. A new installation can have an empty object menu until the administrator publishes an object. The [Storybook catalog](#component-previews) runs independently with local examples.

## Local development

Run the following commands in `mp-frontend/`. Use Node.js **26.14.0** and pnpm **12.26.0**, matching the [development image](Dockerfile) and [package manifest](package.json). This directory has its own [lockfile](pnpm-lock.yaml).

```sh
pnpm install --frozen-lockfile
pnpm storybook
```

| Goal | Start | Open |
| --- | --- | --- |
| Try a component with local data | `pnpm storybook` | [Storybook](http://localhost:6006) |
| Inspect the standalone application entry | `pnpm dev` | [Vite](http://localhost:3201) |
| Register or sign in with Go | Follow the [development setup](../README.md#development-setup) from the repository root | Caddy at the configured `HTTP_PORT`, by default [localhost:3200](http://localhost:3200) |

Standalone Vite has no API proxy. Without the Go identity service the entry page offers a retry. For connected work, Caddy serves the application, the [browser API](../docs/ARCHITECTURE.md#browser-and-integration-api-contracts) and WebSocket upgrades on [one origin](../docs/ARCHITECTURE.md#browser-access-and-frontend-development). Use `/api/web` for browser features. The versioned integration API has a separate authentication contract.

Compose mounts the source, translations, public assets, HTML entry and Vite configuration. Rebuild after dependency changes. Run `bash scripts/dev/test-down.sh` from the repository root to stop the project and retain its data.

### shadcn/ui

The [component configuration](components.json) selects Base Maia. Run `pnpm exec shadcn info` from this directory to inspect the preset. Preview a registry update with `pnpm exec shadcn add button --diff`. Keep the [CRM adapters](../docs/architecture/CLIENT_RUNTIME.md#component-conventions) for field state, sizing, keyboard navigation and portal placement when adapting generated files.

The optional [shadcn MCP server](https://ui.shadcn.com/docs/mcp) runs as `pnpm exec shadcn mcp` in this directory. For explicit Base Maia lookups use `@maia/button` or `@maia/tabs`. The default registry can return Radix metadata in MCP clients. The application runs independently of MCP.

## Connected routes

| Route | Current behavior |
| --- | --- |
| `/register` | Enter the full name, email address, username and password. A private invitation link fixes the email address or, for older invitations, the username. The client signs you in automatically after registration. |
| `/login` | Sign in by username or email with an optional remembered session. The form handles the remaining attempts, timed blocks and blocks requiring a manual reset. |
| `/reset-password` | Follow the private link issued by an administrator to set a new password, then sign in. |
| `/` | Go directly to `/crm` with a valid session. An unknown authenticated path offers a link to the workspace. |
| `/crm` | Open the first visible CRM object, Home when the CRM menu is empty, or Tasks for tasks-only access. The [workspace controls](../docs/architecture/NAVIGATION.md#entry-and-route-ownership) provide navigation, search, favorites and notifications. Select your avatar at the bottom of the sidebar to open the account menu and **Sign out**. |
| `/crm/tasks/:scope?` | Choose a [task scope](../docs/architecture/GO_TASKS.md#browser-workspace) using `inbox` (default), `all`, `mine`, `unassigned`, `today`, `week`, `overdue`, a list UUID or `crm-<Object>`. The older `digest` route opens Inbox. The Week tab groups the selected scope by deadline. Use the List tab’s menu to switch between flat rows and collapsible subtasks. |
| `/crm/dashboard` | Open Home to view or customize the [dashboard](../docs/architecture/GO_PRESENTATION.md#dashboard-datasets-and-table-totals). |
| `/crm/calendar` | Filter the calendar by scheduled CRM objects and individual task lists. |
| `/crm/profile`, `/crm/preferences`, `/crm/notifications` | Manage your profile, interface and regional settings or notification channels in [Personal settings](../docs/architecture/NAVIGATION.md#settings-menu). |
| `/crm/general`, `/crm/settings/catalogs`, `/crm/settings/localization` | Set instance defaults, open catalogs or manage translations. A non-administrator using the older General link can still change their time zone in Interface and region. |
| `/crm/User`, `/crm/Group`, `/crm/Role` | Switch permitted directories in Users and access. |
| `/crm/integrations`, `/crm/webhooks`, `/crm/storage-connections` | Open [API or Outgoing webhooks](../docs/architecture/INTEGRATIONS.md#api-key-lifecycle) or the [storage connection catalog](../docs/architecture/GO_STORAGE.md#connection-catalog) in Integrations. |
| `/crm/environment` | Search and edit [installation variables](../docs/ARCHITECTURE.md#installation-variables) as a human administrator. Follow restart progress and sign in at a new browser origin to confirm it. |
| `/crm/storage`, `/crm/audit`, `/crm/jobs` | Open the authorized System tab for [storage](../docs/architecture/GO_STORAGE.md#administrator-web-api), the [audit log](../docs/architecture/GO_HISTORY.md#administrative-audit) or [background jobs](../docs/architecture/GO_JOBS_API.md#operating-the-queues). |
| `/crm/settings/transfer`, `/crm/settings/export` | Under [Data transfer](../docs/architecture/RECORD_EXCHANGE.md#portable-configuration), import JSON or ZIP and export a JSON selection. The older `/crm/backup` route opens Import. |
| `/crm/workflows` | Browse [automation settings](../docs/architecture/GO_WORKFLOWS.md#editing-and-running-in-the-browser) by grant or filter [run history](../docs/architecture/GO_WORKFLOWS.md#execution-and-recovery) by process. Administrators can [monitor pending assignments](../docs/architecture/GO_WORKFLOWS.md#monitoring-assignments). Launch buttons are available on lists and cards. Assigned questions open in the task inbox. |
| `/crm/workflows/:key`, `/crm/workflow-actions` | Edit a process graph or configure its manual actions with the corresponding [grants](../docs/architecture/ACL.md#file-and-administration-permissions). |
| `/crm/:object` | Load permitted [view tabs](../docs/architecture/RECORD_VIEWS.md#connected-workspace), fields and records. Service-only objects stay out of ordinary CRM lists. With task access, `/crm/Task` redirects to All tasks. Choose New record to allocate a private draft. |
| `/crm/:object/record/:id`, `/crm/:object/draft/:id` | Open a saved card or resume a draft. In-app links preserve the originating list, calendar or card. Expand or resize the [card](../docs/architecture/RECORD_CARDS.md#panel-and-navigation) to show up to three columns as space permits. |
| `/crm/trash`, `/crm/trash/:object` | Open [Trash](../docs/architecture/NAVIGATION.md#entry-and-route-ownership) from any workspace page. Review, restore or permanently delete records with the required permissions. The task trash is available at `/crm/trash/Task`. |
| `/crm/settings`, `/crm/settings/new`, `/crm/settings/:object` | Open the [object manager](../docs/architecture/GO_METADATA.md#browser-object-builder), create an object, edit its definition or inspect General and edit permissions for custom roles. The older `/crm/settings/metadata` link opens Objects. Restore archived objects here or open an object to restore its fields. Use the manager to [transfer definitions](../docs/architecture/RECORD_EXCHANGE.md#portable-configuration) between installations. |

Drag the right edge of the main menu to resize it. On narrow screens the expanded menu overlays the workspace. Administrators can open **Layout settings** from the account menu to edit the [CRM menu](../docs/architecture/NAVIGATION.md#shared-crm-menu) and [card layouts](../docs/architecture/LAYOUTS.md#editing-a-card) in place. **Cancel** and **Save** float above the avatar.

Type in [Global search](../docs/architecture/CLIENT_RUNTIME.md#search-favorites-and-notifications) in the sidebar or open it with the magnifying glass in the compact menu. Use the arrow keys and Enter to open a record, task or setting. Enter without a selection or **Show all** opens the full results page. Choose a tag with the tag button or click its label in a list or card to see records and tasks with that exact tag. Filter records by object or change pages. Closing a result restores the same selection and position. The notifications dialog has separate tabs for the inbox and favorites.

In CRM and Tasks, use **Search** next to **Filters** below the tabs to narrow the current view. Clearing search and temporary filters keeps the [view filter](../docs/architecture/RECORD_VIEWS.md#view-filters-and-smart-filters) in place.

The [entry flow](../docs/architecture/CLIENT_RUNTIME.md#entry-and-navigation) preserves the requested internal destination through sign-in and first administrator setup. Sign-in and both registration forms offer **Remember me** unchecked by default. If automatic sign-in fails after account creation, use `/login` with the new credentials. Registration is already complete.

The page follows the system theme by default and supports English and Russian. [Entry preferences](src/entry-preferences.ts) remember local choices and sync explicit changes from the current tab at sign-in. Opening an existing session reads the account settings.

## Component previews

[Storybook](.storybook/main.ts) discovers `src/**/*.stories.tsx`. Its [preview](.storybook/preview.tsx) loads the shared stylesheet, scrolling behavior, Lingui and TanStack Query providers. The examples below use local data. Submitting a form in Storybook creates no account or CRM record.

| Storybook group | What to try |
| --- | --- |
| Workspace → [Auth](src/Auth.stories.tsx) | Login, Registration and Invitation use the [application form](src/AuthForm.tsx). An invited address is locked. Choose Login Warning, Login Locked or Login Blocked to compare restrictions. |
| Workspace → [Shell](src/ui/shell/Shell.stories.tsx) | Switch [object views](../docs/architecture/RECORD_VIEWS.md#workspace-preview), try global and local search, add sample records and use the account menu to compare access as different users. |
| [Календарь](src/ui/calendar/Calendar.stories.tsx) | Explore [calendar views](../docs/architecture/RECORD_VIEWS.md#calendar-previews) with local studio bookings. Fold or filter resource categories, drag a shared booking between rooms, zoom the timeline from one day to five years or [plan a recording project](http://localhost:6006/?path=/story/calendar--gantt). Compare [manual and automatic scheduling](../docs/architecture/RECORD_VIEWS.md#gantt-planning) while dragging linked tasks. Shrink a bar to a point to create a milestone. In [Gantt and resources](http://localhost:6006/?path=/story/calendar--planning), compare shifts and fixed bookings from other lists, change assignees and preview the nearest interval available across the assigned resources. |
| Foundations → [Typography](src/ui/Typography.stories.tsx), [Type Scale](src/ui/TypeScale.stories.tsx) and [Order Preview](src/ui/OrderPreview.stories.tsx) | Compare twelve font families, adjust text roles, and preview spacing, surfaces and buttons on a sample order. |
| Foundations → [Primitives](src/ui/Primitives.stories.tsx) and [Tags](src/ui/Tags.stories.tsx) | Compare control sizes, states, grouped segments, badges, pills, icons and avatars. |
| Foundations → [Fields](src/ui/Fields.stories.tsx) | Try tiled or linear card fields, including read-only values. Open Relations and Restricted Relations to compare navigation, tags, collections and labels without card access. |
| Foundations → [Admin Fields](src/ui/AdminFields.stories.tsx) | Compare always-active controls in both layouts. The tiled preview also includes the Monaco expression editor and dynamic filter substitutions. |
| Components → [Records](src/ui/records/Records.stories.tsx) | Switch between Table, List, Kanban and Gallery. In [Table](http://localhost:6006/?path=/story/components-records--table) and Virtual Table, choose 25, 50, 100 or 200 rows and jump to a numbered page. The compact example in Default also offers 10. Virtual Table uses 25,000 local rows. |
| Components → [Record Card](src/ui/card/RecordCard.stories.tsx) | Open [Panel](http://localhost:6006/?path=/story/components-record-card--panel), Dialog or Company. Try tag search, the priority pill and the schedule popup. Drag the panel’s left edge or use arrow keys on its separator. |
| Components → [Rich Text](src/ui/RichText.stories.tsx) | Type `/` at the start of a paragraph to open the Tiptap block menu. Use arrows and Enter to choose or Escape to close. |
| Components → [Feedback](src/ui/feedback/Feedback.stories.tsx) | Try alerts, toasts, dialogs and the local validation form. Submit first, then correct a value to see the message update. |

### Comparing themes

In **Workspace → Shell**, open the floating layout panel. Both Sizes and Colors have a Tabs category for the view bar. Choose a palette independently for each role in light and dark mode. Assign an element a role and shade to follow later palette changes, or choose a fixed swatch. Try changing Primary and compare the selected breadcrumb, record links and sorting icon across stories. The section rail starts with its own Slate swatches.

The [preview store](src/ui/preview-theme.ts) shares role palettes and color assignments across stories on the same origin when browser storage is available. Dimensions and other demonstration controls stay local to the story. Copy the full layout before reloading. The preview store is separate from the [account theme API](../docs/architecture/PREFERENCES.md#browser-theme-in-go).

For the entry form, change the `ornament` argument to `dots`, `waves`, `cubes`, `orbits`, `fans` or `links`. Use `failure` for a service error and `retryAfterSeconds` on Login Locked for a different duration.

### Working with records

- In **Record Card**, move through three sample records in order. Each record keeps its own draft while you change records or switch between the side panel and dialog. Save and discard affect that sample only. Use the adjustments button to open the movable card settings, switch on the four-column guide and compare placements. Copy all exports the layout as JSON without sample data. To show copy actions for field values, enable Copy values under Blocks. The default canvas is 640px (four 160px columns, two columns per unit) with 5px padding on either side. Settings reset on reload.
- Click the outlined plus in the tag row. Enter reuses a matching name or creates and links a local tag. Select a suggestion to link it instead. The priority selector, stage strip, all-day mode, repeat options and multiple reminders demonstrate presentation choices. They do not define additional task attributes or write to the server.
- In **Fields**, edit a text value and press Enter or leave the field to commit locally. Escape cancels. In a relation, open the detailed picker, change the selection and apply. Dismissing the picker discards its unconfirmed choices.
- In **Records → List**, choose one or two lines, group by stage, client or owner and toggle hierarchy. A child in another group appears at the top level of its own group. Clear grouping to see the full tree.
- Drag a row to the highlighted slot. Hold it over an eligible parent for half a second to nest it. With a row focused, Space starts or finishes a move and Escape cancels. Up and Down move between siblings or groups. Shift with Up or Down adjusts position inside a group. In hierarchy mode, Left promotes a row and Right nests it under the previous sibling.

See the [component conventions](../docs/architecture/CLIENT_RUNTIME.md#component-conventions) and [record views](../docs/architecture/CLIENT_RUNTIME.md#record-views-and-feedback) for the reusable controls and interaction contracts.

## Checks

Run [focused local checks](../docs/TESTING.md#local-development-checks) from `mp-frontend/`. For a board change, select the affected scenarios by name.

```sh
pnpm exec vitest run src/workspace/Boards.test.tsx -t 'reorders only visible columns'
pnpm test:e2e e2e/workspace-builder-board.spec.ts -g 'colors the board'
```

The following commands cover the full client. The Playwright install step prepares Chromium and its system dependencies.

```sh
pnpm typecheck
pnpm test
pnpm exec playwright install --with-deps chromium
pnpm test:e2e
```

To verify a static build of the catalog, run `pnpm exec storybook build` in this directory. The output goes to `storybook-static/`. This builds the component catalog. The [Go preview artifact](../docs/RELEASING.md#go-backend-preview) ships without a browser bundle.

[Playwright](playwright.config.ts) normally starts a temporary Vite process at `http://127.0.0.1:4173`. Select a browser suite with a path, for example `pnpm test:e2e e2e/record-live.spec.ts`.

| Area | Browser coverage |
| --- | --- |
| Entry and workspace | [Registration and login](e2e/auth.spec.ts), [keyboard order](e2e/auth-focus.spec.ts) and [workspace session](e2e/workspace-session.spec.ts) with intercepted IAM responses |
| CRM routes with controlled responses | [Record lists and views](e2e/workspace-views.spec.ts), [record cards](e2e/workspace.spec.ts), [closing and switching cards during field saves](e2e/workspace-card-leave.spec.ts), [task lists and planning](e2e/workspace-tasks.spec.ts), [global and local search](e2e/workspace-search.spec.ts), [shared navigation](e2e/workspace-navigation.spec.ts), [calendar and booking](e2e/workspace-calendar.spec.ts) |
| Settings with controlled responses | [Groups and personal routes](e2e/workspace-session.spec.ts), [object and field autosave, access matrices, delayed responses and concurrent editors](e2e/builder-fields.spec.ts), [object publication, pipeline board, analytics, accounts and restore](e2e/workspace-builder-board.spec.ts), [directory grants and role membership](e2e/workspace-identity.spec.ts), [integration grants and search across pages](e2e/workspace-integrations.spec.ts), [Storage connections, System tabs, job status and assignments](e2e/workspace-storage.spec.ts), [configuration transfer](e2e/workspace-backup.spec.ts) |
| [Automations and jobs](e2e/workspace-workflows.spec.ts) | CRM and Tasks landing pages, delegated audit and draft access, queue capacity, deferred edits, job monitoring, approvals, object actions and a checked selection with repeated preview after input edits, using controlled API responses |
| Fields | [Editing](e2e/field-edit.spec.ts), [international phone numbers](e2e/phone.spec.ts) and [read-only relation hover](e2e/field-layout.spec.ts) |
| Relations | [Pickers](e2e/relations.spec.ts), [tags](e2e/relation-tags.spec.ts), [collections](e2e/relation-collections.spec.ts), [polymorphic links](e2e/polymorphic.spec.ts), [clearing and atomic membership edits](e2e/relation-clear.spec.ts) |
| Editors | [Monaco expressions](e2e/expressions.spec.ts) and [Tiptap blocks in a creation draft](e2e/rich-text.spec.ts) |
| Kanban | [Variable-height card windows](e2e/board.spec.ts) with independent scrolling, drag and drop, keyboard moves and refreshes |
| Scheduling | [Gantt planning](e2e/workspace-calendar-gantt.spec.ts) and [resource calendars](e2e/workspace-calendar-resources.spec.ts) |
| Live data | [Controlled HTTP and WebSocket responses](e2e/record-live.spec.ts) exercise pending edits, stale acknowledgements, access changes, disconnects and virtual scrolling across 25,000 records and 60 columns. |

### Checking a running installation

Set `PLAYWRIGHT_BASE_URL` to an isolated development project's URL to use Caddy. The [development image](.dockerignore) excludes `e2e/`, so the standalone fixture tests skip this mode. The normal navigation tests still intercept IAM.

The [live sign-in test](e2e/auth-live.spec.ts) uses an existing account and real Go endpoints. Supply `PLAYWRIGHT_BASE_URL` with the local installation URL and set `MPCRM_E2E_LOGIN` and `MPCRM_E2E_PASSWORD` in the local environment. Run `pnpm test:e2e e2e/auth-live.spec.ts`. It checks account identity, default and remembered session cookies, reload and sign-out. See [UI testing](../docs/TESTING.md#user-interface-testing) for choosing the appropriate checks.
