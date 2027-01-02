# Changelog

Published sections describe their respective releases. For current installation and recovery procedures see [Operations](docs/OPERATIONS.md).

## 0.1.0-beta.2

This pre-release is intended for functional testing on an isolated installation.

### Upgrade requirements

- Follow the [beta.2 upgrade procedure](deploy/INSTALL.md#update-to-beta2) from alpha.3 through beta.1. Update all services together. **This upgrade is one-way.** Verify a full backup and copy file stores separately before starting. Beta.1 requires no new installation migration. Alpha releases still require the [catalog migration](docs/OPERATIONS.md#catalog-migration).
- Review objects named `Contact` or `Contacts`. Without an explicit type, both now default to Contact. Select Basic explicitly if an existing object serves another purpose.

### Added

- Arrange events, tasks and bookings from the calendar actions menu. Drag items between the right panel and the grid. Drag previews and timed drops use the configured duration. Move events between time slots and the all-day row. Scheduled parents remain visible until their last subtask is scheduled. Returning a booking requires confirmation before resources are released.
- Choose Basic, Contact or Catalog in object settings. New installations include an editable Contacts directory. Switching away from Catalog and back restores saved categories.
- Enable Team independently of Assignee and access groups. Select multiple contact directories for Contact and Contacts. When both relations are enabled, the primary contact appears first in the collection.
- Choose a link color independently of the accent. Blue is the default. Neutral follows the text color in each theme.

### Changed

- The global calendar reads schedule fields from object metadata. Personal visibility, display preferences and local calendar mappings remain available.
- Configure Kanban on each board. Existing boards retain inherited settings until a view overrides them.
- Relation settings include separate switches for manual creation and creation from a relation field.

### Fixed

- Both rows of appearance settings tabs stay readable when the preview and application use different themes.

## 0.1.0-beta.1

This pre-release is intended for functional testing on an isolated installation.

### Upgrade requirements

- Upgrade from alpha.3 through alpha.7 with the original Compose project and mounts. Before starting, take a [complete backup](docs/OPERATIONS.md#backup-and-recovery) and copy the file stores separately. **This upgrade is one-way.** To recover an older version, restore the pre-upgrade backup and matching file stores in a separate installation.
- The installer moves [definitions, translations and permissions into PostgreSQL](docs/architecture/GO_METADATA.md#postgresql-catalog-and-upgrade). It retires the original files after verification. Make subsequent changes through the administration tools. Manual file publication is no longer available.
- Review the migration report for polymorphic relations that used `disabledCreateTargets`. A field’s creation setting now applies to all its target types. To block creation of a target through every relation, disable **In relations** on that object.
- The upgrade links pending workflow questions to tasks for recipients with task access. Existing Inbox links and published templates continue to work. Update the client, server and proxy together for the new document blocks.

### Added

- Configure [workflow assignments](docs/architecture/GO_WORKFLOWS.md#workflow-assignments) with task templates, formatted descriptions, tags and reminders. Answer from the card or its checkbox. Deleting a pending task requires confirmation and permission to cancel the run and its unfinished branches.
- [Rich text fields](docs/architecture/FIELD_VALUES_GO.md#versioned-documents) support two to four columns, tables, inline images, audio and video players, YouTube embeds and Monaco code blocks. External media load in the browser.
- Create and manage smart filters and tags in two collapsible sections at the bottom of the task sidebar. A tag opens matching tasks across all accessible lists.
- Tasks support [multiple reminders](docs/architecture/GO_TASKS.md#recurrence-and-reminders) before the scheduled time, at a specific instant or in a daily digest. Existing single reminders carry over.
- Administrators can configure creation in lists and relations separately, set conditions for creating linked records and prevent deletion or archiving when a rule matches.
- Administrators can [transfer selected configuration and permissions](docs/architecture/RECORD_EXCHANGE.md#portable-configuration) between installations with different roles. An [encrypted system package](docs/OPERATIONS.md#transfer-a-system) also carries accounts, history and attachments. Review affected records and keep individual local values before replacement.
- Administrators can edit the [factory settings](docs/architecture/GO_METADATA.md#factory-protection) allowed by the installed release and reset individual overrides to their factory values.

### Changed

- Clicking a CRM tag narrows the current table while preserving the active search and filters. **Show all** opens matching records across CRM objects.
- The [task list](docs/architecture/RECORD_VIEWS.md#task-list-sections) opens with completed work folded. A hierarchy keeps each branch with its root. A flat list groups each task by its own status.
- Switching between workflow assignments and ordinary tasks reuses one side panel. Answer forms opened from a task card follow the workspace theme.
- Task lists align tags and subtask arrows with the checkbox. Moving the pointer over a row reveals its action menu. Keyboard and touch users can still open the menu directly.
- The refreshed CRM interface brings personal accent colors, consistent controls, animated action menus and a more compact quick task form. Actions collapse to icons when space runs out.
- A browser tab shares one [WebSocket connection](docs/architecture/LIVE_UPDATES.md) across the workspace, tables and cards. When a connection is unavailable, users can open and edit records over HTTP. Idle cards no longer reread their data on every heartbeat.
- Scheduled repeats create the next task when the previous one is completed or becomes overdue. A series based on actual completion waits for that event. The next task keeps its planned dates, and its reminders run independently.
- Formula and filter editors use the installation’s configured relation depth. Backup and recovery preserve that setting.
- Record cards, table cells, object settings, role permissions and preferences merge independent edits and let the later editor choose between conflicting values.
- [Field conditions](docs/architecture/FIELD_VALUES_GO.md#dynamic-rules) show the effect of a match as you change the defaults. **Read-only** and **API only** are mutually exclusive. Upgrades and imports preserve creation-only restrictions and existing conditions, including when the first saved value was empty.
- Archiving a field removes its placements from cards, saved views and related tables. If a formula or automation still uses the field, the editor identifies where to change it.

### Fixed

- Tables keep their scroll position while reconnecting, even if the first HTTP request fails. Opening a search result for an unavailable object now explains that access or availability has changed.
- Failed reads now show a retry action inside the affected view. Table and Kanban headings remain available when the data request fails.
- Kanban releases stalled moves after ten seconds and checks for a saved change without resubmitting it. Column actions share the same size and background.
- On opening a task, the CRM link appears with the other fields. The status stays in place while the card loads.
- The task digest respects access to individual schedule fields. A hidden task or an expired digest can no longer suppress today’s notification.
- Quick entry in Today and Week respects default reminders. A colleague’s deadline change preserves a reminder being edited. A failed save keeps the booking choice for an identical retry.
- Empty related tables show the full placeholder without a redundant scrollbar. Card and chat buttons align with their neighbors, and workflow actions retain their color in the menu.
- [Field help](docs/architecture/GO_METADATA.md#field-help) appears on keyboard focus without an extra Tab stop. Escape dismisses hints without discarding input. Validation messages take priority.
- The browser and server count list separators consistently in long translated messages.
- Group-scoped lists share one membership check per SQL source across filters, ordering and pagination. Closing a parent card after deleting a linked record skips the duplicate history entry.
- Lists, menus and editors reuse permissions for unchanged rows. A single retry restores all missing task type permissions after a failed request.
- A lost response to an automation launch or a booking replacement can be confirmed without repeating the action. The workspace confirms a saved edit even after losing access to the record.
- Personal error history keeps authorized import and webhook delivery explanations across reloads. Copied worksheet errors use the row number shown on screen.
- Transitions and approvals explain independent input errors together. Webhook addresses and worksheet headers show validation errors beside the input. API v1 diagnostics omit internal captions.

### Known limitations

- During a WebSocket outage, other users’ edits may appear only after a refresh or reconnection. The HTTP fallback does not show who is currently editing a field.
- Automatic updates through the regular public release channels exclude pre-release versions.

## 0.1.0-alpha.7

### Upgrade requirements

- Upgrade directly from alpha.3 through alpha.6 using the existing Compose project and mounts. Back up each installation and copy file stores separately. Alpha.3 and alpha.4 still require the one-way alpha.5 migration; alpha.5 and alpha.6 need no new database migration. **Rollback to alpha.6 or any earlier release is not supported.** Recovery requires restoring the complete pre-upgrade backup and matching file stores in a separate installation; do not run an earlier image against alpha.7 data.

### Added

- The formula engine includes 39 server and editor functions: arrays and collections (`JOIN`, `FIRST`, `LAST`, `ANY`, `ALL`, `COUNT`, `COUNT_DISTINCT`, `COUNTBLANK`, `SUM`, `AVG`, `MIN`, `MAX`), text (`CONCAT`, `CONTAINS`, `REPLACE`, `TRIM`, `LEFT`, `RIGHT`, `SUBSTRING`, `LENGTH`), logic and conditions (`IF`, `AND`, `OR`, `NOT`, `IS_NULL`, `IS_EMPTY`), numeric operations (`ABS`, `CEIL`, `FLOOR`, `ROUND`, `POWER`, `MOD`), the currency compatibility check (`SAME_CURRENCY`) and date/time operations (`TODAY`, `NOW`, `DURATION`, `DATE_DIFF`, `DATE_ADD`, `DATE_SUBTRACT`).
- Formula expressions are available consistently through the function registry and API discovery, Go and PostgreSQL executors, static result-type compilation, metadata dependencies and React/Monaco editors. Formula and field insertion share one menu and autocomplete projection.
- Duration fields use whole seconds and the existing Duration model. `DURATION` accepts seconds (`s`), minutes (`m`), hours (`H`), days (`D`) and weeks (`W`) without changing the stored field representation.
- Date arithmetic preserves the first Date or DateTime argument and uses the existing Duration seconds contract for `DATE_ADD` and `DATE_SUBTRACT`; `DATE_DIFF` returns integer seconds without the Duration field limit, while mixed Date/DateTime operands remain statically typed.
- `TODAY` and `NOW` have a single clock reference within an evaluation. Virtual computed fields can use changing time normally; stored fields reject direct and transitive dependencies on the changing current time.
- Computed fields expose their resolved result type consistently in metadata and record schemas, including all scalar result kinds and collection-derived results such as `MIN`, `MAX`, `FIRST` and `LAST`. This makes computed fields available for card layouts, table columns, filters, sorting and formula editors.

### Changed

- **Update all** refreshes stored calculations through a background schema plan while keeping the field manager open. The editor refreshes automatically on success and reports failures without silently retrying synchronously.

### Fixed

- Double-quoted JSON strings in bare formulas are parsed as text literals, so separators such as `", "` work in `JOIN` without `{{…}}`. Quotes between template insertions remain literal.
- SQL collection producers no longer expose invalid ordinal columns in scalar subqueries, so stored and virtual `JOIN`, `FIRST` and `LAST` expressions project correctly on live cards. The parser also preserves nested calls, template text literals and zero-argument calls such as `TODAY()` and `NOW()`.
- Read-only and read/write expression paths keep field names, hints and signatures synchronized, and unresolved or inaccessible formula values remain distinct from explicit null or zero values.
- Formula catalog results are cached once for the expression editor and compatible signatures are validated without hiding the function menu.

## 0.1.0-alpha.6

### Upgrade requirements

- [Update from alpha.3, alpha.4 or alpha.5](deploy/INSTALL.md#update-to-alpha6) using the same Compose project and mounts. Back up the installation and copy file stores separately before updating. Keep the original images and configuration.
- Alpha.5 needs no new database migration. Alpha.3 and alpha.4 run the [one-way alpha.5 migration](CHANGELOG.md#010-alpha5) on upgrade. Review permissions and pipeline exit conditions before starting the new image.
- Update the browser client and server together. Earlier clients cannot read the new quick entry settings. To return to a previous release, [restore the pre-upgrade backup](docs/OPERATIONS.md#recover-to-a-new-installation) with its file stores.

### Changed

- Kanban shows a dropped card immediately, including while the server checks required fields. Column counts and sums follow the move. A refused or cancelled move restores the previous placement. Task checkboxes and title styling follow the same interaction.
- Task boards can hide quick entry for the whole board or individual columns. CRM task lists and their boards omit quick entry. The compact board form places priority beside the date controls. List and board forms share the expansion animation. Soft arrow buttons submit tasks and comments.
- The top loading bar responds to user actions at a steady speed. Floating success, warning and error messages expire after one, two and three seconds respectively. Recovery controls remain available.

### Fixed

- Loading more cards keeps existing schedules visible. Variable-height cards stay separated, scroll under the header and clip at the rounded lower edge. The task state indicator is centered in its tag.
- Completing or cancelling a pipeline stage explains when open subtasks block the change. The server checks again at commit and rolls back the transition if a subtask has reopened.

## 0.1.0-alpha.5

### Breaking changes and upgrade requirements

- **Back up before upgrading.** [Update directly from alpha.3 or alpha.4](deploy/INSTALL.md#update-to-alpha5) using the existing Compose project and mounts. The installer migrates the database and publishes new metadata. Returning to an earlier version requires restoring the pre-upgrade backup and matching file stores. Changing the image tag cannot undo the migration.
- Use the **alpha.5 backup tool**. Back up external PostgreSQL or Redis services independently. A [separate `--secrets` directory](docs/OPERATIONS.md#preserve-the-settings-key-separately) is required for saved installation settings, even after a reset, or when the server receives an OAuth secret.
- **Pipeline stage exit conditions are off by default.** To keep enforcing saved conditions, set `MP_KANBAN_OUT_COND=true` in the server environment [before the first alpha.5 start](deploy/INSTALL.md#preserve-pipeline-exit-conditions). Check the active value and preview a restricted transition before reopening traffic. Re-enabling a rule only affects subsequent moves.
- For a new [whole-system ZIP v1 import](docs/architecture/GO_LEGACY_IMPORT.md#pipeline-stages-and-transitions), set `MP_KANBAN_OUT_REQUIRED=true` to enforce fields required on stage exit. Earlier imports put those requirements on individual transitions, where they remain active independently of this switch.
- Check [task list membership](docs/architecture/GO_TASKS.md#visibility-and-assignments) before updating. Personal lists admit the owner and invited users when sharing is on. A shared list with selected members admits only those users. These rules also apply to administrators and API Users.
- CRM tasks and their descendants require access to the owning CRM records. When a task becomes inaccessible to its assignee, the system clears the assignment and [releases the synchronized performer](docs/architecture/GO_RESOURCES.md#synchronizing-the-task-assignee). Check **Unassigned** after upgrading.
- Applying metadata restores [General’s standard record permissions](docs/architecture/ACL.md#role-templates-creation-and-migration) on every object, including archived objects. This replaces earlier exceptions for General. Custom roles keep their object policies. Where a legacy policy separates delete, archive and restore, its widest grant now governs both moving records to the trash and restoring them. Role memberships stay intact.
- Review [delegated settings](docs/architecture/ACL.md#file-and-administration-permissions). Roles with `jobs.create` gain queue and schedule management. API key issuers can list, rotate and revoke keys. Issuance alone grants no outgoing webhook management. Editing automations includes activation and incoming webhooks. Manual action settings have separate permissions. Check action editors’ grants before they change buttons or API commands.

### Added

- Administrators can search [Environment variables](docs/ARCHITECTURE.md#installation-variables) under **System** and edit a value directly beside its name. Host deployment settings stay with the operator. Administrators can override or reset Google and Yandex OAuth credentials without editing `.env` or restarting CRM. Stored secrets show only whether they are configured. Changes to the allowed workflow HTTPS origins now trigger a checked restart with automatic rollback if startup fails. The initiating tab waits through a temporary disconnection and shows the outcome. CRM restores the previous settings if syncing the new file’s directory fails and alerts the operator if it cannot verify a rollback.
- Set and reset [upload, session and sign-in limits](mp-backend/README.md#environment-variables) in **System**. Save applies the full batch after validation. Administrators can also change the trusted login proxy through a prepared route or select the direct peer.
- Switch CRM to a [prepared browser address](docs/OPERATIONS.md#browser-access-and-proxies) in **System**. Follow the link and sign in as an administrator to confirm the change. A failed or interrupted restart retains the previous settings.
- Change [PostgreSQL and Redis connections](docs/OPERATIONS.md#changing-data-connections) in **System**, including a single password. CRM checks access before switching to a prepared service and restores the previous connection if startup fails. The bundled backup tool refuses external data sources.
- [Recover accepted installation settings](docs/OPERATIONS.md#preserve-the-settings-key-separately) without replaying interrupted changes. Use the backup tool’s `--secrets` directory to store the matching key and service credentials separately.
- Open [About](docs/architecture/NAVIGATION.md#entry-and-route-ownership) from the question mark on the left to check the application version, identify local builds and visit the project, changelog and license.
- [Sign in with Yandex](docs/architecture/STORAGE_ADAPTERS.md#yandex-disk) to choose or create a folder on Yandex Disk. Connect multiple accounts and restore access to the original disk after expiry or revocation. Earlier manual connections keep working.
- [Google sign-in](docs/architecture/STORAGE_ADAPTERS.md#google-sign-in) now warns about full Drive access before connecting or reconnecting. Choose an existing writable folder in My Drive, Shared with me or a shared drive, or create a new folder. Connect multiple accounts without copying tokens. Earlier limited grants require fresh consent for full access. The [storage migration](docs/architecture/GO_STORAGE.md#storage-provider-sign-in) keeps existing service accounts and assignments intact.
- Manage local disks and folders in [System → Storage](docs/architecture/GO_STORAGE.md#assigning-destinations) and external connections in [Integrations → Storage](docs/architecture/GO_STORAGE.md#connection-catalog). Check read access and see assignments in either list. You can add an external connection and return to the primary and replica choices you were editing.
- Choose **Configure** on a role card to edit [role permissions](docs/architecture/ACL.md#role-templates-creation-and-migration). Compare aligned columns across **Settings**, **CRM** and **Tasks**. Start with an empty role or copy a role without its members. Set module access, record scopes, field exceptions and access to private values in one save.
- Manage direct roles and groups on the [user card](docs/architecture/RECORD_VIEWS.md#users-and-access). Granting or removing administrator access requires confirmation.
- Authors can [edit and delete comments](docs/architecture/GO_COLLABORATION.md#editing-and-deleting). Administrators can moderate discussions. Replies remain visible when their parent is deleted.
- Choose [available currencies and phone regions](docs/architecture/PREFERENCES.md#currency-choices) and their defaults for the CRM. Set the first day of the week for the workspace or your account.
- [Create an event](docs/architecture/GO_PRESENTATION.md#object-and-global-calendars) by clicking free time or dragging across the full interval. Switch objects in the global calendar card without losing the selected time or draft input. New tasks go to **Inbox** from the global calendar and stay in the selected list from its calendar.
- Choose the shared [calendar resize step and default event duration](docs/architecture/PREFERENCES.md#calendar-timing) in either General or Calendar settings. Drag either editable edge in steps of 5, 10, 15 or 30 minutes without changing the grid or existing schedules.
- Create a folder or list directly from the plus in **Personal** or **Shared** in the [task menu](docs/architecture/NAVIGATION.md#task-lists-and-folders). Rename lists and folders in their own rows. Drag or use Shift with the arrow keys to organize them. Empty shared folders are visible to readers. Folders containing only inaccessible lists stay hidden.
- Open **Settings** from a [task list’s menu](docs/architecture/NAVIGATION.md#task-lists-and-folders) to edit its icon, color, sharing and availability as a booking source together. The **Task types** tab shows types for the list’s boards and types without a board. Change the performer workload or require a result there. Create boards on the **Boards** tab. If a linked board fails to load, retry from either tab to see the full set of available boards and types.
- Invite colleagues to a [personal task list](docs/architecture/GO_TASKS.md#visibility-and-assignments) or pause sharing without clearing invitations. Removing a member lets you reassign or clear affected tasks and confirm changes to their bookings together.
- Set [booking permissions per resource](docs/architecture/GO_RESOURCES.md#per-resource-booking-permissions) independently of resource administration. Boards can reserve all selected resources automatically. When a slot is busy, keep the desired dates in the backlog without a partial reservation.
- Create [outgoing webhooks](docs/architecture/GO_WEBHOOKS.md#standalone-rules) without an API key. Choose record, relationship, assignment, pipeline or task events in the same dialog as the HTTP request. Filter on previous and new values, trigger a request when a card opens, or schedule it by date or time. Pause a rule and check delivery history. Enable the primary and optional additional addresses independently. A slow receiver leaves the other free to proceed. Resuming delivery starts with new events. Renaming a webhook preserves queued requests, retries and scheduled events. Existing signed subscriptions keep working.
- [Outgoing webhooks retry failed deliveries](docs/architecture/GO_WEBHOOKS.md#delivery-recovery) for at least an hour. Check each attempt in delivery history. Recovery keeps its pace across repeated failures and skipped batches. If the last address fails, administrators receive a notification and can restore delivery for new events.
- Launch an [outgoing webhook](docs/architecture/GO_WEBHOOKS.md#named-actions) from a record, a selection, the global actions menu or API v1. Enable the button and API independently without changing the rule’s activation or recipients.
- [Preview a webhook request](docs/architecture/GO_WEBHOOKS.md#preview-and-test) using a sample record. Test both addresses together before enabling a rule and compare their responses without changing normal deliveries. Pipeline tests identify automatic messages as tests while retaining the example’s previous and next stages.
- Integrations can [read and post record comments](docs/architecture/GO_COLLABORATION.md#integration-comments) through API v1, including replies and mentions. API Users can edit and delete their own comments. Retrying a post with the same comment ID and content avoids duplicate messages and notifications.
- Find [settings by name](docs/architecture/CLIENT_RUNTIME.md#search-favorites-and-notifications) in the sidebar search. Results show the path to each setting and take you straight to its control. Going back restores the table filters and scroll position.
- Approve or decline [workflow requests](docs/architecture/GO_WORKFLOWS.md#workflow-assignments) and fill out forms from cards in the task inbox. Requests pending before the upgrade appear there too.
- Send selected records individually or in [JSON batches](docs/architecture/GO_WEBHOOKS.md#batch-delivery) from outgoing webhooks and automation HTTP steps. Choose the batch size independently of the rate limit. Even a final batch of one stays an array.
- Limit the [request rate per address](docs/architecture/GO_WEBHOOKS.md#address-rate-limits) for outgoing webhooks and automation HTTP steps. Parallel runs and retries share the same quota. A receiver returning HTTP 429 can ask CRM to pause with `Retry-After` while other addresses keep receiving requests.
- Send an [HTTP request](docs/architecture/GO_WEBHOOKS.md#workflow-request-bodies) with a text template, all readable record values, selected fields or the changes that started the workflow. Choose what to send independently of the fields that trigger a run.
- Add alternative [trigger conditions](docs/architecture/GO_WORKFLOWS.md#triggers-and-human-work) to one automation. Compare previous and new values to catch a status transition. A matching edit starts the process once.
- Use **Create from template** in an [automation’s row menu](docs/architecture/GO_WORKFLOWS.md#creating-an-automation-from-a-template) to start a separate, inactive draft. The editor points out which integrations need configuring before publication.
- Run a [record action from the card header](docs/architecture/RECORD_CARDS.md#header-commands), including on a user card. Choose the action toolbar or the dropdown menu and set the display order. The dropdown also holds toolbar buttons that no longer fit.
- Run a [global action](docs/architecture/GO_WORKFLOWS.md#global-actions) from the lightning button in any section or through API v1. The command runs independently of the open card and selected rows.
- Create a [named action](docs/architecture/GO_WORKFLOWS.md#named-actions) on its own or from a trigger editor. Workflows and outgoing webhooks can subscribe to the same action. One click or API call starts all eligible handlers. A button with no active handler stays visible with an explanation. The [migration](docs/OPERATIONS.md#updating-and-rolling-back) preserves existing bindings, drafts and queued runs.
- Administrators can see which workflow steps [await a response](docs/architecture/GO_WORKFLOWS.md#monitoring-assignments) and who should answer. Only the assignee can respond.
- Administrators can revisit their own imports, exports and errors in [Operation history](docs/architecture/RECORD_EXCHANGE.md#operation-history). History starts with transfers made after the upgrade.
- Group [tasks and CRM records](docs/architecture/RECORD_VIEWS.md#connected-workspace) by a single-choice field and optionally show a sum for each group. Counts and sums update as rows load. Groups and nested branches retain their expanded or collapsed state.
- Set a [limit on tasks in progress per assignee](docs/architecture/GO_TASKS.md#preview-and-commit) alongside the board limit. Both count tasks hidden by filters or permissions. Unassigned tasks count only toward the board limit.
- Choose a color for each [named task column](docs/architecture/GO_TASKS.md#task-board-columns). By default the color still reflects whether the column keeps a task open, completes it or cancels it.
- Configure [conditions and required fields](docs/architecture/GO_PRESENTATION.md#column-conditions) for a single-choice field value, pipeline stage or named task column. The same rules apply on the board, in cards and through supported API and automation commands. [Task conditions](docs/architecture/GO_PRESENTATION.md#related-task-conditions) can check the parent or a single matching subtask on another board in the same list.
- When you move a card, one dialog asks for [missing required fields](docs/architecture/GO_PRESENTATION.md#required-fields). On a task card this includes any required result. CRM checks the final values and saves them with the move. Cancelling or failing a check leaves the record and its position intact.
- Use [Allowed transitions](docs/architecture/GO_PRESENTATION.md#allowed-transitions) in a column menu to change destinations. Open **Configure** to edit any [pipeline transition](docs/architecture/GO_PIPELINES.md#transition-rules). Its conditions and required fields apply only to that route, alongside enabled stage rules. Disabling a route preserves its settings, including roles, field changes and automations.
- Attach [automations](docs/architecture/GO_WORKFLOWS.md#column-automations) to entry, exit or a specific pipeline transition. Prepare fields before saving or queue work that runs after commit. Existing [transition hooks](docs/architecture/GO_PIPELINES.md#capacity-history-and-workflow-requests) still run after saving. Creating a record and returning to a column both count as entries. Reordering within a column skips these rules.
- Administrators can change seven [Kanban switches](mp-backend/README.md#environment-variables) in **System → Environment variables**. Entry checks and automations default to `true` (`MP_KANBAN_IN_COND`, `MP_KANBAN_IN_REQUIRED`, `MP_KANBAN_IN_AUTO`). Their exit counterparts (`MP_KANBAN_OUT_COND`, `MP_KANBAN_OUT_REQUIRED`, `MP_KANBAN_OUT_AUTO`) and extra route restrictions on ordinary and task boards (`MP_KANBAN_TRANS`) default to `false`. Turning a feature off hides its controls and suspends its rules without deleting them. Pipeline routes and built-in task constraints still apply.
- Customize [CRM and task list rows](docs/architecture/RECORD_VIEWS.md#connected-workspace) with a field below the title, two pairs of labeled fields, two independent badges and an optional avatar or cover. Earlier saved lists keep their field arrangement.

### Changed

- Open [Layout settings](docs/architecture/LAYOUTS.md#editing-a-card) from the sidebar account menu. The editing session stays active across panels and creation dialogs until you save or cancel it.
- New records use a single [Save button](docs/architecture/RECORD_CARDS.md#editing-and-leaving) at the bottom of the card. Closing an edited draft asks for confirmation. Switching object types in the calendar or a relation keeps the header in place when both forms use the same opening mode.
- [Deletion commands](docs/architecture/CLIENT_RUNTIME.md#control-colors-and-grouping) use the same red theme color for buttons, icons, menu items and confirmations across CRM and administration.
- Configure ownership, group and calendar fields from object settings. [Relations](docs/architecture/GO_METADATA.md#relation-authoring-in-react) support creation rules for each direction and target. Upgrades add missing reverse fields while preserving existing links and restrictions.
- A one-time upgrade resets [card opening defaults](docs/architecture/RECORD_CARDS.md#panel-and-navigation). Direct links open a side panel. Creation and related records open in dialogs. Calendars and Kanban boards each have independent settings for opening and creating CRM records and tasks. Both default to dialogs.
- Start [quick entry](docs/architecture/GO_TASKS.md#browser-workspace) in a task column header. Add a title, priority, schedule, duration and separate deadline. The form expands on focus and respects reduced motion. A blank title keeps **Add** disabled. A failed save retains the draft. Use **Create** in the toolbar for the full card.
- [Complete or cancel tasks](docs/architecture/GO_TASKS.md#preview-and-commit) from a list, tree, card or board. Pending checks and required result prompts keep the previous status and position visible. If a task is blocked, open an accessible subtask or predecessor from the message and retry.
- [Inbox](docs/architecture/GO_TASKS.md#browser-workspace) shows all visible ordinary tasks without a list, including unassigned tasks and work assigned to other people. CRM tasks and their subtasks stay with the CRM object. Quick entry in Inbox no longer assigns new tasks to you automatically.
- Switch between the task list, assignees, deadline week and boards. [Drag a task](docs/architecture/RECORD_VIEWS.md#dragging-a-task-across-views) to another list or change just its assignee or deadline.
- New boards use manual booking by default. Boards with previously required resources switch to [automatic booking](docs/architecture/GO_RESOURCES.md#task-consistency) on upgrade. A booking can synchronize the task assignee with the person booked.
- Open sessions refresh permissions, settings and records after changes and reconnection. [Live highlights](docs/architecture/CLIENT_RUNTIME.md#live-records-in-react) point to changed fields, cells and related sections. A second change restarts the highlight without reporting a cancelled animation as an error.
- [List views](docs/architecture/NAVIGATION.md#workspace-spacing) in CRM and Tasks now align with the left edge of settings pages. Rows and quick task entry fit the available space up to 960 px, including beside an open card.
- CRM and Tasks [lists](docs/architecture/RECORD_VIEWS.md#connected-workspace) load more rows as you scroll. Returning from a card keeps your place and selection. If loading fails, you can retry while the rows you have already read stay available.
- Display edits now save automatically. The [view menu](docs/architecture/RECORD_VIEWS.md#crm-view-commands) drops the manual save, reset and shared default commands. Administrators who can manage both scopes can use **Shared** to switch an editable tab between personal and shared while preserving its settings and record permissions. Each accessible pipeline keeps its own permanent tab.
- **Create** and available actions stay beside the tabs. The actions dropdown appears only when needed. [Filters and local search](docs/architecture/RECORD_VIEWS.md#view-filters-and-smart-filters) now sit below them with favorite and active filters and the calendar controls. Use **Configure → View filter** to save conditions with the tab. Clearing temporary filters and search leaves these conditions in place. Older built-in tabs [copy accessible linked conditions](docs/OPERATIONS.md#kanban-and-saved-views) when possible and pause if a link is unavailable.
- Use **Configure** on a [Kanban board](docs/architecture/RECORD_VIEWS.md#kanban) for grouping, card order, creation, colors, totals, visible fields and applicable limits. Reorder columns by dragging or with the keyboard. Open a column menu to insert a neighbor on either side or edit the selected stage. Changes to pipeline metadata still require confirmation.
- [Kanban cards](docs/architecture/RECORD_VIEWS.md#kanban) show covers at their original proportions, centered avatars and selected local and related fields in order. Empty values stay blank. Cards omit the grouping field, stages and task status. Open the record from its title or edit tags and dates directly when permitted.
- New production installations keep PostgreSQL, Redis, private state and local files in `data/` beside `compose.yaml`. Existing deployments can [move their Docker volumes](deploy/INSTALL.md#move-existing-docker-volumes-into-data) without changing the application version.
- Type in [Global search](docs/architecture/CLIENT_RUNTIME.md#search-favorites-and-notifications) in the sidebar to see up to ten suggestions from [records, tasks and settings](docs/architecture/QUERY_API_GO.md#global-search) you can access across the workspace. Use the arrow keys and Enter to open a suggestion or press Enter directly for all results. The compact menu keeps the search button. The results page separates records, tasks and settings. Select a tag in search or click its label in a list or card to see records and tasks with that exact tag on the same page. Full results load once, including matches beyond the first 200. Switch tabs, filter by object or change pages without repeating the search. Returning from a card or setting restores the selected tab and position. Submit the search again to see recent changes.
- Choose [Global search fields](docs/architecture/GO_METADATA.md#global-search-fields) in object settings, including on [Task](docs/architecture/GO_METADATA.md#factory-protection), to find existing records by text, description, formatted notes, phone number, email, URL or displayed automatic number. Search individual entries in multiple contact fields and enter a phone number with or without formatting. Title matches come first. Suggestions and results highlight one readable excerpt per content match. The [database migration](docs/OPERATIONS.md#installation-diagnostics) adds storage for searchable document text.
- The [settings menu](docs/architecture/NAVIGATION.md#settings-menu) groups personal preferences, CRM settings and administration. Each section opens its first permitted tab. **Profile**, **Interface and region** and **Notifications** each have their own page.
- Switch between users, groups and roles in **Users and access** and open records in a side panel. **Integrations** groups API keys, webhooks and [external storage connections](docs/architecture/GO_STORAGE.md#connection-catalog). Choose a provider to add an account or upload a Google Drive service account JSON file. **System** groups storage assignments, audit logs, background jobs and installation variables.
- Restore archived objects from **Objects** and fields from the object editor. Search catalogs and translations in their own tabs.
- **Automation** lists draft, inactive and published workflows together. Filter run history by process.
- A single dot on the [Publish button](docs/architecture/GO_WORKFLOWS.md#publish-a-process) shows whether a workflow has pending changes, is current or failed validation. A rejected graph stays saved with its unfinished steps. If another editor publishes the same draft, CRM keeps your local changes and warns you before saving or withdrawing the new publication.
- Create and edit [workflow actions](docs/architecture/GO_WORKFLOWS.md#editing-and-running-in-the-browser) in a dialog over the list. Existing links open the same dialog. Saving preserves your list filters. Choose from the shared color palette and searchable icon catalog, or hide the icon. Preview the button before saving. A button prompts for workflow inputs only, even when the same action requires extra API parameters.
- The **Import** tab in **Data transfer** recognizes JSON packages and legacy ZIP archives. Choose objects and records for a JSON package on the **Export** tab.

### Fixed

- [Pipeline previews](docs/architecture/GO_PIPELINES.md#read-and-transition-a-card) check for a missing result or blocking subtasks when the move would complete a linked root task. A rejected move leaves the stage, task and workflow queue unchanged.
- In manual order, dropping a [Kanban card](docs/architecture/RECORD_VIEWS.md#kanban) keeps the previewed position even if a nearby card changes height just before release. In automatic order, the server applies the selected sort.
- A restored tab refreshes [workspace access](docs/architecture/CLIENT_RUNTIME.md#workspace-synchronization) and task lists even when the browser initially reports that a reachable local CRM is offline.
- [Saved cards](docs/architecture/RECORD_CARDS.md#editing-and-leaving) close or open the selected record on the first click after a successful field save. After switching rows in the table, Back returns to the list even if the first card was still opening. Removing and adding links in a multiple relation sends one update. A rejected edit stays available for correction.
- [Workflow drafts](docs/architecture/GO_WORKFLOWS.md#editing-and-running-in-the-browser) retain unfinished JSON and formula inputs, including HTTP bindings cleared by **Create from template**.
- Inline forms open sooner after you launch a record action. The worker checks for new steps as soon as the launch commits. Single launches show prompts and errors without a separate success message.
- [Autosave](docs/architecture/CLIENT_RUNTIME.md#leaving-autosaved-settings) keeps the latest object and preference edits during slow requests. Navigation waits for confirmation. Failed saves and conflicts keep the draft available for review and retry.
- Settings dialogs preserve edited forms on Escape or an outside click and prevent duplicate submissions.
- Administrators can change the CRM time zone independently of their own. Reset your personal time zone to follow the CRM default again.
- [Kanban columns](docs/architecture/RECORD_VIEWS.md#kanban) keep their configured width and fill the available height on CRM, pipeline, task and related record boards. Headers always show a color dot and the full count of accessible matches. The optional total below the title uses the same filters and search, including unloaded cards. Scroll columns independently beneath fixed headers and quick entry. The board renders only nearby cards. Drag or use the keyboard to reach positions beyond the visible rows. Each column loads more cards automatically and offers a local retry, including **Week**, **By assignee** and **Without a board** in Tasks. Loading a task status or assignee column now skips unrelated candidates earlier.

### Removed

- Removed the retired Python and Vue application from `app/`. The Go server still supports [migration from a ZIP v1 archive](docs/architecture/GO_LEGACY_IMPORT.md#whole-system-migration).

## 0.1.0-alpha.4

### Added

- Create a linked record from a single relation, tags, a list or a [related table](docs/architecture/RECORD_CARDS.md). The dialog uses the target's creation layout, shows its starting stage and fills in the source record on the paired field.

### Changed

- Choose the application image using `MP_CRM_IMAGE_REPOSITORY` and `MP_CRM_IMAGE_TAG` in `.env`. The release archive supplies both values. The installer verifies the image against release evidence.

### Fixed

- When a pipeline has no transition back to a working stage, reopening a linked main task now explains the pipeline restriction.
- Tags, lists and tables now agree on whether a related record can be created. An explicit restriction still takes precedence.

### Upgrade from alpha.3

Keep the existing project, credentials and volumes. Follow the [one-time Compose change](deploy/INSTALL.md#update-from-alpha3), then run `docker compose pull && docker compose up -d`. This transition needs no schema migration. To return to alpha.3, select its tag in the same file and repeat the commands. Older installations still require migration to the Go stack.

## 0.1.0-alpha.3

This is the first MP CRM pre-release with the Go server and React client in one application image. It includes live record editing, configurable views, task planning and a visual workflow editor.

**Use a fresh installation with separate volumes.** The [interactive installer](deploy/INSTALL.md#interactive-installation) prepares the environment and Compose file. On first startup, the installer service initializes the database before Caddy serves the client. Keep access private until you register the first administrator in the browser.

### Moving from the previous stack

1. Keep the previous installation and a verified backup, including a separate copy of file storage. Export a ZIP v1 archive from the source. In-place upgrades from alpha.1 and alpha.2 and cross-version rollback are unsupported.
2. On the new installation, open `/crm/backup` before adding users or custom objects. Preview the whole archive and review the [conversion limits](docs/architecture/GO_LEGACY_IMPORT.md#whole-system-migration). The destination administrator keeps the local login, email and password.
3. Apply once. If the response is lost, inspect the destination before retrying. Check permissions, workflows, history, files, views and representative records before switching users. Full migration preserves historical values of ordinary fields with formulas. Test recalculation by changing an input. An enabled formula requires a compatible optional field without a creation default. Some legacy settings require manual configuration.

### Added

- Choose a single-select field to group a CRM list or [Kanban](docs/architecture/RECORD_VIEWS.md#kanban). Name the board and choose an existing field or open the standard field editor to create one. Cancelling leaves the object unchanged. The tab menu now offers **Visible fields** on both regular boards and pipelines.
- Choose **Schedule** in [Visible fields](docs/architecture/RECORD_VIEWS.md#displaying-schedules) to display a record’s dates together. Cards keep their schedule in the header. Filters, formulas and aggregates still use the individual fields.
- Configure [task board columns](docs/architecture/GO_TASKS.md#list-boards-and-backlog) with completion and cancellation outcomes. Each list has a board and a backlog for unassigned tasks. Built-in filters offer personal groupings by weekday or assignee.
- Use the shared [card layout editor](docs/architecture/LAYOUTS.md) for tasks. Organize subtasks, resource requests and [task relationships](docs/architecture/GO_TASKS.md#task-relationships). Make [custom fields](docs/architecture/GO_TASKS.md#custom-task-fields) available everywhere or restrict them to a list or board.
- Choose workflow values by caption, save unfinished drafts and publish changes in one action. Editing an active workflow withdraws it when the editor has publication rights. Administrators can inspect [run history](docs/architecture/GO_WORKFLOWS.md#execution-and-recovery) for every initiator. A task move can request missing information inline or through an assignment.
- The [workflow editor](docs/architecture/GO_WORKFLOWS.md) saves named blocks and their positions. Drop blocks on connections, build loops on the diagram and run parallel branches with an optional shared next step. Call subprocesses with typed inputs, reserve task resources, read and write workflow service fields, send [direct HTTPS requests](docs/architecture/GO_WEBHOOKS.md#direct-workflow-requests) and collect form answers with approvals. Activate or remove processes from the list. Processes can also start on a card opening, relation change or scheduled date.

- Open **Layout settings** from the account menu to edit the [CRM sidebar](docs/architecture/NAVIGATION.md#shared-crm-menu) and [card layouts](docs/architecture/LAYOUTS.md#editing-a-card) together. Move entries between folders, edit names in place and arrange fields, sections and tabs. Cancel and Save float above the account button and stay available after closing a docked card. Save writes only changed layouts and menu settings.
- Enable [Description](docs/architecture/GO_METADATA.md#record-description) in object settings for a rich text editor with slash commands and draggable blocks. Tasks include it by default. [Checklist fields](docs/architecture/FIELD_VALUES_GO.md#factory-types) support adding items with Enter and marking them complete on the card.
- [Calculated fields](docs/architecture/CALCULATIONS.md#live-card-results) preview results from unsaved input on records and drafts. [Related fields](docs/architecture/QUERY_API_GO.md#related-display-fields) can be selected from the visible fields menu.
- Pick several [tags](docs/architecture/FIELD_VALUES_GO.md#system-tags) without reopening the picker. Click a tag to find matching records across objects. Administrators can rename and recolor a tag from its context menu. Other open tabs refresh their choices.
- The [task workspace](docs/architecture/GO_TASKS.md#browser-workspace) separates Inbox, All tasks, My tasks, Today, Week and Overdue from personal lists, shared lists, CRM sources and resources. Choose a calendar week or seven days starting today. Give lists names, colors and icons, and select them independently in the [global calendar](docs/architecture/GO_PRESENTATION.md).
- [Task and CRM boards](docs/architecture/RECORD_VIEWS.md#object-view-defaults) share column controls. Drag a header to reorder the whole column or use Shift with Left or Right. Authorized editors can click the dot to the left of the title to change the option’s color everywhere its catalog is used. Column settings include WIP limits for authorized pipeline editors. Manage visibility from the view tab.
- [Workspace navigation](docs/architecture/NAVIGATION.md#returning-to-a-section) restores the last destination within each section, including record views, calendar sources and task timelines, across reloads in the same browser tab.
- New objects start with a table. Scheduling and pipelines add [automatic tabs](docs/architecture/RECORD_VIEWS.md#connected-workspace). Choose **Add** in the tab strip’s three-dot menu to create named views, including independent boards grouped by single-select fields.
- [File fields](docs/architecture/CLIENT_RUNTIME.md) accept drops and keyboard selection. The object editor supports single and multiple attachments. Drop files directly into a comment or use its paperclip.
- Administrators can delegate access to the user directory, roles and groups, and shared filters. ZIP v1 migration maps ordinary settings to read-only metadata access. Review imported [job permissions](docs/architecture/GO_LEGACY_IMPORT.md#administrative-permissions) because `jobs.update` now controls queues and schedules.
- Administrators can delegate [audit, automation and scheduling permissions](docs/architecture/ACL.md#file-and-administration-permissions). Published record buttons without inputs run in one click. The [queue screen](docs/architecture/GO_JOBS_API.md#operating-the-queues) shows capacity changes before confirmation and supports record lookup by name for deferred edits.

- The task menu supports [resource categories](docs/architecture/GO_RESOURCES.md#planning-views) with list, timeline and calendar views. Individual limits can be set within a category maximum. Scheduled attendance is checked across roles of the same user.
- [CRM root tasks](docs/architecture/GO_TASKS.md#synchronizing-a-crm-record-and-its-root-task) synchronize titles, configured dates, priority and outcomes. Tasks added from a record appear under its root. Linking an ordinary task to a record keeps it in its own list. ZIP v1 migration restores supported schedule bindings, task card fields, resource requests and list templates.
- The [pipeline strip](docs/architecture/GO_PIPELINES.md#read-and-transition-a-card) follows the graph order after reopening. Use the clock to inspect entry times and elapsed durations for each visit.
- [Role settings](docs/architecture/ACL.md) separate entry to CRM and Tasks and allow delegated access to manual actions and API keys.
- [Calendars](docs/architecture/GO_PRESENTATION.md#object-and-global-calendars) can use a duration and an all-day flag and remember the all-day row height. Tasks keep priority colors and the all-day flag across repeats.
- [Kanban](docs/architecture/RECORD_VIEWS.md) supports manual card positions, automatic ordering by saved sort rules, custom column order and per-column totals. A stage move can collect required fields on the board.
- One object can have several [pipelines](docs/architecture/GO_PIPELINES.md). Widgets show transition counts and total or average time by stage. [Summary tables](docs/architecture/GO_PRESENTATION.md#dashboard-datasets-and-table-totals) group several measures together. Card widgets can use the open record or linked records.
- The [v1 importer](docs/architecture/GO_LEGACY_IMPORT.md) restores compatible pipelines, board positions, task owners, resource booking restrictions, analytics and arithmetic filters including division. Filters support the current user, today's date, the current instant and current or previous calendar periods.

- The [React workspace](docs/architecture/NAVIGATION.md) connects navigation, personal search, saved views, live tables and record cards to Go. Open a card beside the list or expand it. Available board, calendar, Gantt and summary views depend on the object schema.
- Administrators can [edit saved and creation layouts](docs/architecture/LAYOUTS.md) on the card. A to-many field can show a table with separate columns, widths and totals per target. Expand the table, edit permitted cells, open a linked card, or link and unlink records. Create related records with files and links from a saved card or as part of a new card’s draft.
- The analytics API accepts [versioned membership pages and totals](docs/architecture/GO_PRESENTATION.md#totals-for-a-relation-table). It supports filtering, ordering and searching linked rows. Metrics cover the complete matching selection and omit the drill-down filter for this scope.
- Enabled [formulas on ordinary fields](docs/architecture/CALCULATIONS.md#computed-fields-in-go) now recalculate when inputs change. The original type and title placement are preserved. Use object settings to edit a formula. Clients must omit calculated fields from manual writes.
- The [object editor](docs/architecture/GO_METADATA.md#browser-object-builder) supports creating objects, configuring both ends of a relationship and choosing fields for lookups and rollups. Rollups can restrict the related records included in a calculation. The object and policy editors cover a subset of the administration API.
- Administrators can preview a [whole-system migration from ZIP v1](docs/architecture/GO_LEGACY_IMPORT.md#whole-system-migration), review warnings and apply it once to a new installation. The import summary remains visible while the browser checks the catalog revision. Retrying this check does not resubmit the ZIP.
- The [dashboard](docs/architecture/GO_PRESENTATION.md#dashboard-datasets-and-table-totals) supports personal and shared tabs, movable and resizable metrics, charts, lists, tables and activity feeds. Select a metric or chart group to open the matching records.
- [Task planning](docs/architecture/GO_TASKS.md) rejects circular schedules formed by combining task hierarchies with predecessor links, including tasks without dates.
- [Live tables](docs/architecture/LIVE_UPDATES.md#switching-windows-and-applying-changes) reuse exact counts and seek positions across compatible windows. The server routes record signals by source and prepares automatic workflows before taking the journal lock.

- The browser [attachment tree](docs/architecture/GO_ATTACHMENTS.md#expand-the-attachment-tree) includes files from readable comments and replies. The root and [task queries](docs/architecture/GO_TASKS.md) offer optional counts across pages.

- Administrators can [export selected custom objects and records, preview conflicts and apply a JSON package](docs/architecture/RECORD_EXCHANGE.md#portable-configuration). Duplicate search covers both existing and incoming records. Reusing a match redirects imported links and preserves the existing field values.
- The [Compose backup CLI](docs/OPERATIONS.md#backup-and-recovery) pauses Go services, snapshots PostgreSQL, Redis and installation settings, and automatically rehearses recovery in isolation. The copy preserves file references and excludes file storage.
- Save personal and shared smart filters. Mark favorites with a star and click their tags above the view to combine them with AND. Users can [send a personal copy](docs/architecture/QUERY_API_GO.md#sending-a-personal-copy) of a saved view or filter to a colleague.
- The [React client](docs/architecture/CLIENT_RUNTIME.md#entry-and-navigation) signs users in automatically after first administrator setup or registration by invitation. Sign-in opens the requested CRM page or the workspace, with the account and sign-out action in the sidebar account menu. All three forms offer “Remember me” unchecked by default. Login shows remaining attempts and timed or manual blocks. Language and theme choices sync at sign-in.
- The [Storybook catalog](mp-frontend/README.md#component-previews) demonstrates controls, field layouts, record views, themes, calendars, Gantt and resource planning with sample data. The example showing a local photo as both an avatar and a cover is specific to the catalog.

- [React live components](docs/architecture/CLIENT_RUNTIME.md#live-records-in-react) subscribe to the visible table rows and columns or a saved card. They share identical subscriptions and apply changes without an extra initial read.
- Browser [live pages](docs/architecture/LIVE_UPDATES.md#live-pages) deliver the current card or table window and subsequent changes over WebSocket. Clients can jump to a row offset, change columns and receive updated related values even when the source record version stays the same. Change notifications remain available.
- A [single relation member deletion](docs/architecture/RECORDS.md#atomic-membership-edits) can return the updated relation and version with `Prefer: return=representation`, saving a follow-up read.
- The [Go runtime](docs/ARCHITECTURE.md#go-process-and-service-ownership) runs the HTTP API, background work and local operator interface in one daemon. [Browser sessions](docs/architecture/AUTHENTICATION.md), [integration credentials](docs/architecture/INTEGRATIONS.md) and [role grants](docs/architecture/ACL.md) protect separate entry points.
- The browser API supports [comments, favorites and the inbox](docs/architecture/GO_COLLABORATION.md), [record history](docs/architecture/GO_HISTORY.md), [Web Push](docs/architecture/GO_PUSH.md) and [preferences](docs/architecture/PREFERENCES.md).
- A local [table benchmark](docs/TESTING.md#concurrent-browser-table-benchmark) measures throughput, response latency, CPU and memory across five load levels using a disposable installation. The [mixed workload](docs/TESTING.md#concurrent-users-on-different-tables) compares simultaneous requests across three objects and three permission profiles. The [write workload](docs/TESTING.md#concurrent-updates) verifies saved versions, projected fields and competing edits.

- The [Go CLI](mp-backend/README.md#migrations-and-maintenance) can pause and resume the application for backups, clear disposable caches and apply migrations on request. The one-shot Compose installer requests pending migrations through the CLI.
- GitHub Actions builds a [Linux amd64 Go backend preview](docs/RELEASING.md#go-backend-preview) and checks a fresh installation and restart alongside [parallel backend tests](docs/TESTING.md#go-backend-checks).
- Tables, cards and browser drafts can request [related values](docs/architecture/QUERY_API_GO.md#related-display-fields) through up to two singular links. The Go reader batches membership and label queries across fields.
- [Hidden fields](docs/architecture/GO_METADATA.md#hidden-record-fields) are excluded from runtime record and editor responses, including attachment access through those fields.
- Administrators can [protect individual fields](docs/architecture/ACL.md#protected-field-values) and grant access per object to browser and API users. Existing row and field permissions still apply.
- The browser can load a [versioned layout](docs/architecture/LAYOUTS.md) with its authorized field definitions and reuse unchanged metadata with an ETag. [Validation endpoints](docs/architecture/FIELD_VALUES_GO.md#browser-editor) check record edits, draft graphs and relation changes before saving.
- Both record APIs support [expressions, lookups and rollups](docs/architecture/CALCULATIONS.md), [duplicate detection and merging](docs/architecture/RECORDS.md#finding-duplicates) and [trash and restoration](docs/architecture/RECORDS.md#trash-and-restoration).
- The Go backend supports [tasks](docs/architecture/GO_TASKS.md) with private lists, dependencies, reminders and recurrence, task workflow triggers and [resource reservations](docs/architecture/GO_RESOURCES.md).
- The browser API can [preview CSV and XLSX imports, create new records and export a selection](docs/architecture/GO_JOBS_API.md#csv-and-xlsx-exchange). Administrators can [import compatible business definitions, active records and links from version 1 ZIP archives](docs/architecture/GO_LEGACY_IMPORT.md).
- New Go record uploads use [named storage folders](docs/architecture/GO_STORAGE.md#record-file-layout) that follow record titles and use a short suffix only for name collisions. The browser API can [expand an attachment tree](docs/architecture/GO_ATTACHMENTS.md#expand-the-attachment-tree) through up to four levels of readable relations.
- The Go browser API supports [kanban, calendars and analytics](docs/architecture/GO_PRESENTATION.md). Both APIs can preview and commit [pipeline transitions](docs/architecture/GO_PIPELINES.md) with capacity limits and stage history.
- Administrators can publish [versioned processes](docs/architecture/GO_WORKFLOWS.md) in Go. Buttons, API calls, record changes, pipeline transitions and schedules can start work that continues across restarts, including forms and approvals.
- Administrators can rotate integration credentials. API clients can invoke bound processes, receive [signed webhooks](docs/architecture/GO_WEBHOOKS.md) and discover [their permitted API](docs/architecture/GO_OPENAPI.md).
- The Go [browser and integration APIs](docs/architecture/QUERY_API_GO.md) support selected record fields, typed and text filters, cursor pagination, sorting, optional totals, NDJSON pages and title search across accessible objects.
- The Go [storage settings API](docs/architecture/GO_STORAGE.md#browse-and-create-cloud-folders) can browse and create folders on Google Drive and Yandex Disk before saving a connection.
- The [storage service](docs/architecture/GO_STORAGE.md) accepts files, backup artifacts and logs with an optional replica and background copy repair. Operators use [storage and database tools](docs/OPERATIONS.md#backup-and-recovery) to create and restore snapshots.
- The Go daemon runs durable background jobs, configurable queues and scheduled exports. A user can submit a bulk import or export and find their own runs and results through the [jobs web API](docs/architecture/GO_JOBS_API.md).
- File access and delegable administration settings now use published per-resource role grants. The General role can upload and download ordinary files after assignment. See [file and administration permissions](docs/architecture/ACL.md#file-and-administration-permissions).
- Go password sign-in now limits consecutive failures per login and IP. The API reports the last five attempts before a block and the remaining wait or need for a manual reset. Operators can override the four attempt thresholds and reset an IP through the web administration API or the local CLI. See [password sign-in limits](docs/architecture/AUTHENTICATION.md#password-sign-in-limits-in-go).
- Browser and integration clients can [save a graph of related records](docs/architecture/RECORDS.md#saving-a-draft-graph) in one transaction, read both ends of a relation and update a single link. New objects receive a configurable, required title field.
- The browser API keeps a [private creation draft](docs/architecture/RECORDS.md#editing-a-server-side-draft) in Redis for 24 hours after the last access. Draft edits validate without saving CRM rows. Final save verifies the complete graph and supports retry after a lost response. A confirmed rollback leaves the draft editable.
- Go clients can address validation failures by field and draft UUID, edit several versioned records in a graph and see nonblocking required-field warnings when opening an incomplete record.

### Changed

- Open records through their titles in [tables](docs/architecture/TABLES.md). Double-click a writable short text, email, phone, URL, integer, decimal or duration cell in the main table to edit it in place. Sort from the entire column heading and drag its thin edge to resize.
- Opening a card keeps covered columns ready for its return. A loading indicator follows the upper edge of the workspace. Rename a saved view directly in its tab.
- [Saved cards](docs/architecture/RECORD_CARDS.md#panel-and-navigation) share one layout at all widths. Resize or expand a card to arrange the main block, tabs and comments in up to three columns. Right-click the expand button to choose the default opening mode. Existing `detail` layouts remain stored. React uses `compact` for saved cards and still supports a separate creation layout.
- [Search](docs/architecture/CLIENT_RUNTIME.md#search-favorites-and-notifications) filters the current view as you type. The popup previews up to five matches from other objects. **All results** includes the current object. The sidebar now holds the account menu, and notifications sit at the bottom of the section rail.
- [Quick task entry](docs/architecture/GO_TASKS.md#browser-workspace) expands in the list or directly in a board column. Set a priority beside the title and use the card schedule editor or date shortcuts below it. List entry also supports tags and additional fields. Leaving the editor cancels the draft without a prompt.
- Click anywhere on a [list row](docs/architecture/RECORD_VIEWS.md#connected-workspace) to open the record. Checkboxes, links and menus retain their own actions. Opening a task or linked record preserves the current screen.
- Task and planning objects are available through dedicated tools and the object manager. Their [factory settings](docs/architecture/GO_METADATA.md#factory-protection) prevent exposing them as standalone CRM directories.
- [Pull request checks](docs/TESTING.md#pull-request-checks) run automatically on pull requests into `main` or `develop`. Pushing a working branch without an open pull request does not start CI.
- The [object manager](docs/architecture/GO_METADATA.md#browser-object-builder) automatically saves changes to existing objects. It supports localized captions, an initial title key and caption, palette colors and confirmed logical deletion of installation objects.
- [Pipelines](docs/architecture/GO_PIPELINES.md) open in a directory with editable names and stable API keys. Single graphs without an authored key now report `main`. Automatic boards use the pipeline name and stage colors.
- The [view bar](docs/architecture/RECORD_VIEWS.md) shows up to five views and keeps the active one visible. A single menu holds creation and active view commands. Gallery tiles keep their dimensions when docking a card and show fields in a single column.
- [Workspace tables](docs/architecture/TABLES.md#paging) keep column widths when a record opens beside the table. Scroll horizontally to reach columns outside the available space. Page numbers and the size selector stay visible while scrolling. Choose 25, 50, 100 or 200 records per page. Compact table widgets also offer 10. The browser tab remembers the choice for each view.
- [Text links](docs/architecture/CLIENT_RUNTIME.md#typography-and-sizing) use the primary theme color at medium weight without underlining. Hover changes the shade in both themes. List titles keep their color while the row highlights.
- Tab and Shift+Tab skip the information icon on every CRM field. Field descriptions remain available to assistive technology and on hover.
- [Browser requests](docs/architecture/AUTHENTICATION.md) use sessions under `/api/web`. External clients need [integration credentials](docs/architecture/INTEGRATIONS.md) for `/api/v1`. Review the permitted API and update integrations before switching installations.
- Saving [one object's permissions](docs/architecture/ACL.md#managing-a-policy) reuses the unchanged schema and stored calculations. Publication verifies table identities, columns and constraints in batches.
- The [React field editor](docs/architecture/CLIENT_RUNTIME.md#live-records-in-react) queues changes per record. Multi-relation edits now send additions and removals together in one [atomic request](docs/architecture/RECORDS.md#atomic-membership-edits), preserving members outside the visible selection.
- Go [record queries](docs/architecture/QUERY_API_GO.md#related-display-fields) reuse access checks and related values within a page and avoid redundant JSON encoding when the result is known to fit.
- [Phone and contact fields](docs/architecture/FIELD_VALUES_GO.md#international-phone-numbers) in Go now reject unknown international calling codes and impossible lengths on assignment, including draft edits. A number of possible length can still be saved when its range is unfamiliar. Existing values remain readable. Check configured phone defaults before publishing metadata.
- The Go API can return [avatar and cover descriptors](docs/architecture/GO_IMAGES.md#record-images-in-collections) for records and links. Each object supports one active `image` field. The gallery can display its preview when the field is visible and included in the compact layout.
- Go record reads expose [navigation per linked record](docs/architecture/RECORDS.md#relation-labels-and-navigation). A readable relation name now shows the target title even without target read access. Review source name grants before switching installations. Clients must handle items with a name and `canOpen: false` but no ID. Regenerate pending record exports if their projection has changed.
- General and newly created roles now have [materialized permissions](docs/architecture/ACL.md#role-templates-creation-and-migration). New objects receive explicit role entries. Template upgrades preserve permissions customized on existing objects.
- Go metadata files carry [format and edit versions](docs/architecture/GO_METADATA.md#postgresql-catalog-and-upgrade). Object ACL saves reject stale edits.
- In the Go record APIs, creators and assigned users both own a record. Group access includes owned records and any record sharing a group with the caller. A user without groups can create and read their own records with group-level grants.
- Making a CRM field required no longer forces existing records to be backfilled. Saving another field remains possible. Go migrations index both directions of ordinary record relationships.
- Go roles now require a unique key on creation. ACL files group permissions by this key. Fields and attributes can inherit their parent access or restrict it to owned records, group records or no records. Existing role assignments and ACL files remain usable.
- Go installations publish record permissions from per-object metadata files. Saving a factory object or its ACL keeps only the local overrides. Preserve the instance’s custom metadata directory with its database and installation state. See [authorization](docs/architecture/ACL.md#managing-a-policy).

- [Detached startup](docs/architecture/GO_CLI.md#process-control) with `mpcrm start -d` reports the child process and its control state. Check `mpcrm status` for application readiness.

### Fixed

- Returning to a list while a record is still opening dismisses the pending card and restores the list width. The opening slide stays visible when mounting the card takes longer than the animation.
- The expand arrow in a two-line list row aligns with its checkbox.
- CRM menu folders respond immediately to repeated clicks while their open or closed state saves in the background.
- [Trash](docs/architecture/NAVIGATION.md) can again restore deleted tasks with the required permissions, including from a direct link.
- Board move errors appear above the workspace. Click the message to open the affected record. Alerts leave the layout in place.
- [Workspace navigation](docs/architecture/RECORD_VIEWS.md#connected-workspace) keeps the table background in place during object changes. Import and export keep their positions while the next table loads. Pending reads no longer flash loading labels. Dashboard widgets open at their measured positions.
- [Table row menus](docs/architecture/TABLES.md#row-actions) take less space between the checkbox and title. Hover the row or use keyboard focus to reveal the menu. Touch screens keep it visible.
- [ZIP v1 migration](docs/architecture/GO_LEGACY_IMPORT.md) preserves cancelled task outcomes and history, booking sources and resource sections on older task cards. A task with a reservation now offers management of that booking instead of creating a duplicate.
- Expanded [related records](docs/architecture/LAYOUTS.md) restore personal table columns and the configured order of table, Kanban and calendar views. Switching views keeps the search and filters within the saved links.

- [Trash](docs/architecture/RECORDS.md#trash-and-restoration) is accessible from every workspace page. Administrators can permanently delete a record or empty one object’s trash after confirmation. A full ZIP transfer blocked by deleted tasks links directly to the affected trash.

- CRM opens Home when the menu has no visible objects, including on a new installation with Tasks enabled.
- [ZIP v1 migration](docs/architecture/GO_LEGACY_IMPORT.md) restores supported administrative permissions, button definitions and the active board order. Obsolete positions in former columns are ignored during import. Moving a card through a normal record edit now clears its previous manual position.

- ZIP v1 migration restores compatible earlier phone and email history, metric formatting and calendar mappings. Preview distinguishes generated pipeline fields from missing data.
- [ZIP v1 import](docs/architecture/GO_LEGACY_IMPORT.md#reading-the-preview-and-receipt) preserves manual task positions across stage conversion and stops reporting skipped fields introduced by automatic column selection. Preview and receipt show how often each warning occurred and where to check the affected settings.
- Packaged clients display processed row counts, validation parameters and tag names in translated messages. The import review and completion screens now have the same substitutions in development and release builds.
- [Whole-system ZIP migration](docs/architecture/GO_LEGACY_IMPORT.md#whole-system-migration) restores compatible v1 appearance, captions, board settings and dynamic filters. The preview distinguishes an omitted filter from a change to sorting or colors. The workspace refreshes its theme and language after a successful transfer.
- [Related tables](docs/architecture/LAYOUTS.md#related-tables) refresh rows and totals on changes to linked records. Idle tables no longer reread loaded pages every 15 seconds. Only the first page requests a full count.
- The record title stays in the heading, even when an older layout repeats it in a section. Other fields can appear in different card sections. Import, publishing, dragging and removing a placement preserve the other placements and their settings. The empty title control is 200 pixels wide where space allows. A filled title fits its text up to two lines. Linear card controls use the same sizing as the component gallery.
- ZIP conversion preserves supported conditional assignments, null checks and separators in text formulas. It also retains supported filters, sorting, read-only fields one link away and separate column choices and widths for embedded and expanded to-many tables. Earlier imports are unaffected.
- [Configuration imports](docs/architecture/RECORD_EXCHANGE.md#portable-configuration) now include creation defaults when checking for duplicates in the database and within a package. An explicit null still suppresses the default.
- In hierarchical lists and Gantt, holding a dragged row over an empty slot no longer nests it under the neighbour that just moved away.
- In the [Gantt preview](docs/architecture/RECORD_VIEWS.md#gantt-planning), dragging a long task by one step no longer jumps to its deadline or fails when its start is offscreen. Timeline zoom now limits style updates to elements with time coordinates.
- In the [workspace preview](docs/architecture/RECORD_VIEWS.md#workspace-preview), recipients can sort a shared table even after manually arranging its rows as a list.
- Independent Go task edits avoid unnecessary scheduling checks and conflicts. [Repeated tasks](docs/architecture/GO_TASKS.md#recurrence-and-reminders) reserve required resources automatically or enter the planning backlog when capacity is unavailable.
- Go analytics reuse a virtual field across measures in the same widget. Custom integer fields enforce numeric limits supplied as decimal text.
- A short first page in a live table after searching, filtering or sorting no longer requests the previous scroll position.
- A delayed save response no longer replaces newer input in React fields. Changing a relation hides values belonging to the previous target, including when two object types share a record ID.
- Closing a relation picker after clearing a link keeps the change. Links to inaccessible records display the permitted label and thumbnail without offering navigation.
- The [browser OpenAPI generator](docs/architecture/API.md) now describes both WebSocket modes, including query changes, row replacements and added columns.
- The Go [record history](docs/architecture/GO_HISTORY.md#commit-boundary) writer now looks up versions by record ID to avoid unnecessary conflicts between concurrent edits to different records.
- A [clean development installation](mp-backend/README.md#clean-installation) now creates a private directory for the Go webhook key so the service account can complete its first startup. The installer reports the failing stage on timeout and checks the daemon’s data connections before recording success.
- Go integration upserts now publish history, live changes and automation events once per committed change. Cancelling a draft save during history processing releases the draft for editing.
- Go checks division in dependent virtual comparisons and templates before accepting a source change. Boards, calendars and analytics now include readable virtual dependencies in their live subscriptions.
- A relation offered by the Go picker can be saved when only an intermediate display label is hidden.
- File copy repair checks the current lifetime of a Go draft before skipping an upload whose initial deadline has passed.
- The Go record graph now saves single membership edits made from the opposite side of a replaced relation. Contradictory full replacements still fail.
- Role imports keep retrying permission publication after a temporary outage or worker restart without creating the roles again.
- The Go metadata API identifies field type changes that require migration and points to invalid relation targets and inverse fields. Custom integer fields reject limits outside the supported integer range.
- Google Drive folder checks follow the continuation token when an intermediate page omits the file list.

### Breaking changes and upgrade notes

- **Tags in `/api/v1`** now use names. Read [`GET /api/v1/tags`](docs/architecture/FIELD_VALUES_GO.md#system-tags) and update stored mappings before writing records. A previous internal key sent as a name can create an unintended tag. Send a single name or an array to replace the selection. Reads return an array of current base names. Renaming a tag leaves record versions unchanged.
- **Task descriptions** now accept a [versioned rich text document](docs/architecture/GO_TASKS.md#task-description) or `null`. Update clients that submit plain text.
- Each list and CRM workspace needs a [board](docs/architecture/GO_TASKS.md#list-boards-and-backlog). Deleting the last board of a surviving list is blocked.
- Review and publish converted workflow drafts to run [inline loops](docs/architecture/GO_WORKFLOWS.md#graph-and-values).
- **Single pipelines** now expose their configured key or `main` in record schemas and [pipeline state](docs/architecture/GO_PIPELINES.md#read-and-transition-a-card). Detect a single graph by the absence of a selector. Existing visits and reports without an explicit graph key remain valid.

## 0.1.0-alpha.2

### Added

- Create first-level related records inside a creation form. Related drafts inherit the parent reference, participate in previews and save with the parent.

- Define when a field value is invalid and specify the reason shown on a rejected save. Conditions compare that field with a literal, a related value or a supported expression. Relation rules can check the selected rows against the values being saved on the owner, including when a payment enters its completed state. Record forms retain rejected input and identify the affected fields.

- Administrators can permanently delete a single record from the trash or empty the selected object’s trash. Unique field set validation identifies duplicates in the trash.

- Configure unique combinations of scalar fields and single-valued relations on an object. Concurrent writes and changes from the inverse relation obey the same constraint.

- Show the system UUID in field settings and make it available in tables, cards, filters and expressions, including before a new record is saved.
- Add read-only UUID and Numerator fields with configurable generation and an action to fill empty values in existing records. Backups preserve Numerator counters.
- Add Expression fields with Excel-style arithmetic and functions, editable tags, draft previews and background recalculation that retains assigned numbers.
- Reserve generated UUIDs and numbers when a creation draft opens so the preview matches the saved record. Cancelling a draft leaves a gap in its number sequence.
- Use versioned calculations in formulas, filters, field conditions and workflow bindings. Workflow forms and approvals can insert values from the trigger and earlier steps. The workflow invocation API accepts optional expression and template bindings.

### Changed

- Allow single, multiple and polymorphic links to use conditional visibility, editability and requiredness. Field rules now use the shared expression editor on the left, with access to the existing rule sources. Align field settings on a four-column grid with a single row per enum option.

- Standardize card, settings, filter and workflow fields on Nuxt UI, including segmented expression controls and native tags for collections. Settings fields and their dropdowns share a responsive 320 px width.
- Reorganize task scheduling around the date range, duration and a combined deadline picker. Keep linear phone fields stable during editing, hide the handset action and give empty single-line inputs room for entry.

- Show dashboard widgets in one full-width column on mobile and in narrow windows while preserving the saved desktop layout.
- Reduce rendering work when opening and scrolling record tables, keep unfinished edits while moving through the table and reuse results when reopening the same filtered view.
- Apply row color changes to open tables without reloading their records.
- Verify attachment size and checksums before uploading to S3-compatible storage. Uploads use temporary disk space on the application host.
- Load more icons as users scroll through the icon picker.
- Show password requirements when accepting an invitation or resetting a password.
- Validate email addresses for new accounts, including the first administrator and new invitees, while preserving existing sign-in credentials and pending invitations.

### Fixed

- Preserve the selection when a unique field set is rejected. Object settings highlight the field and show the server’s reason below the page header.

- Bound expression-block parsing time on the client and server when an unfinished expression contains quoted text.
- Keep card fields and working-hours controls in place when showing validation errors. Contact links use the saved value after editing.
- Show monthly task charts at their intended height and keep tooltip labels and values readable in compact widgets.
- Use the configured date format in both display and editing. Keep table values aligned and preserve the row background while editing.
- Reverse a column or card layout drag using the displaced item's current position.
- Show related-record fields in normal card layouts and keep them read-only.
- Keep task lists visible when opening the mobile task workspace.
- Recover from transient database sampling failures during authentication startup.
- Let Vite hot updates apply without showing a second reload prompt.

### Upgrade and rollback

- Back up the `0.1.0-alpha.1` installation before updating. To roll back, restore the matching pre-upgrade data and configuration and use the original image. New field types, versioned expressions and saved table color rules can make the updated configuration incompatible with `0.1.0-alpha.1`.
- If a reverse proxy supplies its own Content Security Policy, allow `'wasm-unsafe-eval'` in `script-src` for the browser formula engine. The bundled Caddy configuration includes this setting.

## 0.1.0-alpha.1

Initial public experimental release of MP CRM.

### Application

- Configurable objects, fields, relations, option catalogs, and metadata-driven interfaces.
- Custom record layouts, tables, Kanban boards, calendars, and resource planning.
- Task management, task boards, scheduling, and dependencies.
- Visual workflows, pipelines, formulas, lookups, and aggregation.
- Configurable roles, access policies, authentication, and API access.
- Comments, attachments, notifications, and real-time updates.
- Record import and export, configuration transfer, backups, and restoration.
- English and Russian interfaces.

### Installation and operations

- Interactive production and development installers for Linux and WSL 2.
- Installation from published Docker images or source code.
- Bundled PostgreSQL, Redis, and Caddy, with support for existing external services.
- Separate database roles for runtime, publication, and recovery.
- Built-in HTTPS or an existing reverse proxy, including shared Docker networks.
- Local attachment storage or external S3-compatible storage.
- Source-free manual Docker Compose installation using a verified deployment archive.
- Version-specific deployment files and immutable image references.
- Installation, upgrade, backup, and recovery tools.

### Development

- Locked frontend and backend dependencies and consistent runtime versions.
- Separate development environment preparation, dependency setup, and application startup.
- Hot module replacement and development stack rebuilding.
- Isolated disposable test stands with independent databases, storage, and credentials.
- Automated source, browser, integration, deployment, and release verification.

### Fixed

- A backward adjustment of the system clock no longer causes the interface to discard clicks.
- Opening a rich-text field whose document ends in a code block no longer saves a new record revision before the user edits it.
- Calendar queries reuse matching paginated record projections and honor the selected fields.
- Publishing custom email and phone fields on users applies their configured length and collection constraints.
- Record cards retain their summary header while scrolling. Nested layout dialogs accept field selections and new fields, and multi-field groups can be published with valid dimensions.
- After a validation error, a record form keeps a section closed when the user collapses it. A new save attempt opens sections that still need attention.
- Dependency compatibility, request validation, and deployment reliability improvements.

### Compatibility and limitations

This release establishes the public database and release history. Install it
into a clean database. Direct upgrades from earlier private development
installations are not supported.

MP CRM is experimental software. Features and configuration contracts may
change before the first stable release. Keep independent backups of important
data.

See the [Operations Guide](docs/OPERATIONS.md) for installation, deployment,
and recovery procedures.
