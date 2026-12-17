# MP CRM Requirements

## Product Purpose

MP CRM is a configurable platform for managing business data, tasks, resources, and business processes.

The platform is designed to accommodate the needs of different organizations without being limited to a particular industry or predefined business model.

Users must be able to organize their own workflows within a unified system, while administrators must be able to configure data structures, user interfaces, and business logic without modifying the source code for standard use cases.

## Core Product Principles

### Universality

The platform must not impose a particular business model on its users. Application functionality should be built on shared platform mechanisms while allowing for specialized use cases.

### Configurability

Data structures, relations, views, layouts, behavior rules, access permissions, actions, and workflows must be configurable through the application itself.

A human administrator can set the [instance theme](architecture/PREFERENCES.md#browser-theme-in-go). Each signed-in person can override or reset their own settings. Concurrent changes must preserve account isolation and detect stale edits. A change of theme format must keep incompatible overrides out of the active view.

### Metadata protection in the Go backend

An explicit save must publish the affected object definitions, apply compatible schema changes and make the result visible through the metadata cache. The definition files are authoritative. Protected object or field settings in an instance override must be discarded while permitted settings in the same file remain effective. Each metadata file must identify its format and edit revision. Operator publication must preserve valid manual edits when a damaged fragment can be restored unambiguously from the last accepted source. A failed validation must preserve the prior publication. The browser object manager requires administrative access and the public API must not expose structure management.

Factory policies must independently control whether an object or field appears in its metadata manager, whether its settings can be opened, and whether an individual setting can be seen or changed. Each field type declares its available settings and can restrict access to the settings of every field of that type. An object can further restrict a particular field. The composition of each shipped type can be inspected and is read-only. Independently, the manager must support separate access to the field and to each of its generated attributes. Only trusted system definitions can grant these capabilities. For ordinary CRM use, field and attribute visibility, filtering and participation in calculations are separate permissions.

An object's eligibility for navigation, relations, manual relation configuration, filters and calculations must be independently configurable. In particular, administrators may choose User as a relation target even though User cannot appear in the navigation menu. System-managed task relationships must remain possible while the task object is excluded from manual target selection. The [Go metadata contract](architecture/GO_METADATA.md) describes the implemented scope and the separate record-access boundary.

Users must be able to [filter a polymorphic link by object type](architecture/QUERY_FILTERS_GO.md#filter-by-object-type) without choosing a specific record. Both APIs must offer the permitted object keys for that link. With the same permissions and inputs, relation selection, draft validation and save must agree on type conditions and normalized values.

### Computed fields

Expression, Lookup and Rollup use a common calculation engine. Saving a field must infer its result type from its definition, even when no records exist. A virtual field reflects current inputs on every read. Its result type can change without migrating a column. The record editor must be able to preview it locally from authorized data, including unsaved edits. Both record APIs must return the server result.

A materialized field has a fixed result type. Changing it, including through an upstream calculation, requires an explicit migration. Warn the administrator about irreversibility before asking for confirmation. Preserve the old values and reject unconfirmed changes. Lookup can follow the source, copy it once or copy it again when the relation changes. Editing the same linked record must leave both captured values intact. See [computed fields in Go](architecture/CALCULATIONS.md#computed-fields-in-go) for the implemented scope.

### Record drafts and atomic saves in the Go backend

A new creation form must have an independent server-side draft and a usable UUID before its first persistent write. Accepted field edits must survive a page reload via that UUID. An invalid blur edit must leave the entire draft unchanged. Confirmed cancellation discards it. Abandoned drafts expire after 24 hours of inactivity. Only the browser API manages form drafts. A draft can link to saved records by identity and edit newly created nodes. Both APIs support direct, atomic record and relation commands without a draft session. Saving a root and its new related records must either persist the whole connected graph or leave no changes. Required values, including the default title field, must be checked on every new node. Existing records may predate a required field or a validation rule. An unrelated partial update must remain possible. Detail reads and accepted partial saves report visible outstanding problems as field warnings. This applies to static and conditional requirements and to invalid values under current rules.

A saved record must satisfy each requirement or validation rule affected by the command. This includes assigning the field itself, even from empty to empty, changing its controlling inputs or clearing its last required link. A move between two stages covered by the same condition must pass the check again. Leaving the condition or correcting one independent problem must remain possible. Reject a failing command atomically. Identify all safely addressable violations of the proposed state, their reason codes and the relevant submitted edits so a client can request corrections and retry in one command. Administrators may make the title optional. Concurrent edits must not silently overwrite an accepted change. Clients may supply an idempotency key and retry a committed mutation after a lost response. The [Go record API](architecture/RECORDS.md#go-record-api) defines the exchange.

A relation picker must respect access at both endpoints, the configured conditions and occupied one-to-one links. The server must check a newly selected relationship again on save. A direct graph command can create related records and edit versioned existing ones atomically. Concurrent saves must preserve [unique keys](architecture/GO_METADATA.md) and required links. A draft preview must not modify existing records.

A business object can reserve individual values and combinations across its active records. Restoration must fail atomically if another record has taken a released key. Users may [find and merge duplicates](architecture/RECORDS.md#finding-duplicates) within their permissions. The older record survives a confirmed merge. Show proposed choices before committing, favor its populated fields, fill gaps from the newer record, transfer links and permanently remove the duplicate. Administrators can [index fields](architecture/GO_METADATA.md#object-indexes) for filtering and select individual comparison fields, including the title, independently of uniqueness. A match on any one field can suggest a duplicate. A shared contact or a matching name alone cannot justify an automatic merge. Integrations must be able to create or update by a complete unique key and preserve ambiguous submissions for administrator review.

The [field rules](architecture/FIELD_VALUES_GO.md#dynamic-rules) for visibility, requiredness, editability, validation and available options share the query language. Evaluate conditions on the resulting graph, including omitted inputs. For a partial update, the submitted edits determine which violations block the command as described above. Editors need access to safe local conditions and current rule states without exposing private validation predicates.

A browser editor must be able to request a [specific layout](architecture/GO_METADATA.md#editor-layouts) and its authorized field dependencies together. An editor may hide a readable field for presentation. A user without read permission must never receive the restricted value. Browser validation uses the [published limits and rules](architecture/FIELD_VALUES_GO.md#browser-editor) before submission. The server must support checking proposed edits without advancing the record or draft, and must validate the final write again. A multi-relation edit must preserve participants omitted from the requested additions and removals.

### Collaboration in the Go backend

A browser must be able to follow the current authorized values of a card or a window of a table, including selected related fields. Revealing a column must fetch its current values even if the change happened while it was hidden. A successful background refresh should preserve the user's position and pending input without a loading transition or a flash of older data. Apply a link's identity, title, access, image and dependent fields together. A failed save or a conflict must remain visible to the user.

Committed record changes must survive a process restart. A second authorized user can receive [live updates](architecture/LIVE_UPDATES.md#go-browser-protocol), see editing presence and compare a failed save with the current record. Reconnection or a missed change must allow resynchronization without overwriting unsaved input. Current record and field permissions apply to [history](architecture/GO_HISTORY.md), including historical references. Failed commands and replayed responses create no new event.

The browser provides [comments, replies, mentions, favorites and inbox notifications](architecture/GO_COLLABORATION.md). Recheck access after a role or ownership change. An optional [Web Push wake-up](architecture/GO_PUSH.md) can signal that the inbox needs refreshing without sending business content to push providers.

### Record permissions in the Go backend

Both APIs must enforce the same additive role grants. A user obtains roles directly and through group membership. Each object's policy must be independently retrievable. Factory object definitions and ACLs provide inherited defaults. Factory definition overrides remain sparse. Object ACLs must explicitly store the roles generated for the object. Installation, role creation and object creation must publish the appropriate rights. A factory role migration must preserve operations previously customized by the administrator. Role assignments and group memberships remain transactional CRM data. General must be available on every object and apply only after explicit assignment to the user or one of their groups. A human administrator retains full access regardless of role membership. An ordinary operation requires a grant for the affected row and values. Field and attribute access inherit unless customized. Ownership covers the record's creator and its assigned responsible user, when one is configured. Group access covers owned records and records that share a group with the actor. It is available only for objects with an eligible Group relation. Scope selection and validation must not infer group ownership from the responsible user's memberships. See [authorization](architecture/ACL.md).

A [hidden field](architecture/GO_METADATA.md#hidden-record-fields) must be absent from runtime record and editor responses for every reader, including administrators. Its definition remains manageable and its stored values survive changes to visibility.

An administrator can mark individual fields as [protected](architecture/ACL.md#protected-field-values). New fields start with protection off. Both APIs must require one additional permission per object to read, populate, edit or clear protected values. Existing permissions continue to govern the operation and its scope. Calculations and links retain their own access rules.

A reader can see an authorized [relation label](architecture/RECORDS.md#relation-labels-and-navigation) even when the linked record cannot be opened. Every displayed link must indicate whether navigation is available, including each member of a mixed collection. Editing a different field must preserve existing links.

File content and administrative settings must have separate role grants. A role can independently allow viewing the user directory, viewing roles, groups, memberships and permissions, or reading ordinary CRM settings. These grants must respect record visibility and leave administrative changes restricted. The [resource ACL contract](architecture/ACL.md#file-and-administration-permissions) defines the built-in grants, independent storage purposes and administrative operations that may be delegated.

### Record queries in the Go backend

Both APIs must limit an individual request to [200 root records or explicit root IDs](architecture/RECORDS.md#root-record-limit). Record pages default to 50. Related records have separate limits. Counts must cover the entire authorized selection. File imports and operations over all matches must support larger totals through bounded background steps.

A caller must be able to request selected fields, search titles, filter and sort records, continue through ties and missing values, and ask for the full count separately. The same row and value permissions must apply to the page, its ordering, filter inputs, counts and search matches. A user must not be able to infer a restricted value by negating a filter. A page may end early to respect a size limit. An oversized value must never be silently truncated. The [query contracts](architecture/QUERY_API_GO.md) describe how a client continues or retries.

A table, card or private browser draft can request [display values](architecture/QUERY_API_GO.md#related-display-fields) through one or two singular relations. Each step must respect current permissions. A label alone cannot authorize further traversal. Requests must have a fixed depth and exclude cycles.

A user must be able to combine nested conditions, compare a candidate with a saved card or a private draft, and test membership in the visible values of a related collection in either direction. A comparison can use compatible typed expressions on either or both sides without changing the enclosing group. Users can filter and sort by readable stored and virtual calculations and take the earliest or latest value of a date or datetime collection. Field definitions retain their formula or template source in metadata. The catalog must derive the result type, dependencies and operations during publication without sending records. Each calculation has independent access rights to its result. Reading a result does not grant access to its inputs. Keep hidden fields out of the editor and withhold the local program if its dependencies cannot be published to that reader. The server still supplies the permitted result. Invalid computed values must be diagnosed before committing a change or publishing a materialized field. Query filters are evaluated on the server. The editor must be able to discover supported functions, ordered argument hints, accepted kinds and literal bounds. Users must be able to distinguish related record counts, present values, distinct values and missing values. The [filter language](architecture/QUERY_FILTERS_GO.md) defines supported operations, compatible inputs and the distinction between empty and inaccessible values.

The client must be able to discover [readable objects and available actions](architecture/QUERY_API_GO.md#object-catalog-and-row-actions) and apply [personal and shared views](architecture/QUERY_API_GO.md#saved-views). Administrators can delegate creation, editing and deletion of shared filters. Changing a shared layout or sort order requires an administrator. Browser users can [send a personal copy](architecture/QUERY_API_GO.md#sending-a-personal-copy) of a view or saved filter to another user. Each owner controls their own copy. A view must preserve its criteria and respect the current reader's permissions. Losing access to a filter input must never silently broaden the selection.

Within the same browser tab, reloading or switching between [workspace sections](architecture/NAVIGATION.md) must restore the signed-in user's last available destination and view, including task lists, object settings and calendar source selections. Explicit links and browser history take precedence. Opening a record from a task list, calendar, search or another record must preserve the screen where the user was working. Closing the card returns to that context. Keep the workspace visible across page changes. Pending reads must not flash loading text or clear the table background. Dashboard widgets must appear in their measured positions on entry.

New CRM objects start with a table. Scheduling adds a calendar and each available pipeline adds a named board showing its stages. Users must be able to add [named views](architecture/RECORD_VIEWS.md#connected-workspace), including multiple boards grouped by single-select fields independently of pipelines. Disabling scheduling removes the calendar choice. The add menu must create the chosen presentation immediately with a localized name. Users can rename tabs from their action menus. Calendar navigation and period and layout selectors belong in the tab bar.

A click on either line or the padding of a record list item must open the card. Embedded controls and links keep their own actions. Text links must follow the theme’s primary color at medium weight without underlining. Hover changes their color slightly. A list item highlights as a unit and keeps its title color stable.

CRM and task boards must support moving an entire column by dragging its header. Each column must keep its cards. The new order must survive a reload without changing the order of stages in the underlying pipeline. Column visibility belongs to the view settings. The column menu gives authorized users access to its WIP limits and stage transitions.

Users with metadata read and update rights may change a column’s color when its grouping field uses an editable catalog. The dot to the left of the title must open the full standard palette without an icon selector or reset action. Choosing a color must update the shared option wherever the catalog is used. Inline options and protected catalogs must remain read-only on the board.

A gallery must use the available width and preserve tile dimensions when a side card opens wherever space permits. Each tile shows a title and one vertical stack of fields. An avatar or cover requires both a visible image in the compact card and a gallery setting that permits it.

The [workspace header](architecture/NAVIGATION.md#entry-and-route-ownership) must keep search, notifications and the account menu available with the sidebar collapsed. Global search must wait for input before showing results and retain a nonblank query when focus moves away. Available list actions must remain accessible alongside the [view tabs](architecture/RECORD_VIEWS.md#connected-workspace) while a record is open beside the list.

[Record tables](architecture/TABLES.md) must fill the available width and retain column choices across visits. Administrators control the visible fields of built-in and shared tabs, subject to each reader's permissions. Each reader controls their own widths and column order. The default table starts with selection controls, available row actions and the accessible title field. The compact row menu appears on hover anywhere in the row, during keyboard navigation and while open. It stays available on touch screens. Users can move the title column and open a record through its title link. The header checkbox selects all matches, including records outside the viewport. The workspace must leave 5 px on each side and below the view by default. The sticky table header must meet the tabs directly with square upper corners. The border rounds only the bottom corners below the paging controls. The table must use the available height and keep the filtered count and paging controls visible, including on a single page. Users can jump to a numbered page and choose 25, 50, 100 or 200 records per page, with 50 as the default. Compact tables also offer 10. Unused space below a short page must match the header.

[Record lists](architecture/RECORD_VIEWS.md#connected-workspace) must support pointer and keyboard reordering. The title and optional stage occupy the upper left. Two-line rows reserve the lower left for the interactive tag field even when empty. An available completion checkbox precedes both lines. Each line can show up to two other fields from the right edge, with enabled priority first by default.

[Record cards](architecture/RECORD_CARDS.md) must show the primary block below the title and above the tabs. Every object has a system `tags` multi-select field. The inline picker must select or create a tag on Enter without opening a record dialog. The installation shares tag names, stable API keys and colors across objects. The tag row ends the block unless a pipeline strip follows it. The main block and linear field sections display a single field across each row at every card width. Multiple relations in these rows use tags. Generated layouts place creation and modification details in Record information on the first tab. An explicit placement of a date or author takes precedence. Field saves run in the background. Rechecking access must preserve the layout and failures must identify the affected field. A tiled multiple relation offers tags or a list. A related table occupies a separate full-width section with one optional heading. Administrators can configure this section from the layout or the relation editor. Both must show the same published setting for each card size. Removing the table must preserve other placements and the relation itself. Saved cards keep comments below all tabs and expose tasks, files and history as separate tabs subject to access and object settings.

An object may enable [priority](architecture/GO_METADATA.md#object-priority) above its record title. Tasks and CRM objects must share the editable priority catalog. Disabling the feature must preserve stored selections.

In view mode a phone shows its formatted number and a web address is a clickable link. Empty values, a country code alone and a URL scheme alone show no content. Editing exposes the country selector or protocol segment.

Cards must remember the reader's last section choices across records using the same layout. Collapsed sections and widgets must align. Comments must preserve bold, italic, strikethrough, inline code and web links when sent and reopened. The docked comment input must grow upward when adding lines or attachments, keeping the attachment and send actions visible. A saved record with an accessible discussion must offer comments at the bottom when the layout has no explicit placement.

Object settings must separate general properties, fields, relations, indexes, pipelines and permissions. Localization has its own directory. The object manager must use the same localized names as navigation. On creation users specify the title field key and caption. On subsequent edits they select an eligible field by its localized caption. Administrators must be able to archive or explicitly confirm logical deletion of eligible installation objects. Enabling Tasks requires Calendar. Calendar can also be enabled independently. Only a single-choice field with fixed options can define Kanban columns. An active pipeline enables the board and controls its grouping field. The Pipelines tab must list names and stable keys before opening an editor. Each pipeline has a name that an authorized editor can change. Its automatic board shows that name and the configured stage colors.

Creating and editing a field must present shared settings in the same order before type-specific controls. Field lists must expose separate archive and delete actions where permitted. Administrators create links on the Relations tab.

Shared [choice catalogs](architecture/FIELD_VALUES_GO.md#contacts-and-shared-choices) have their own identity, name and ordered options. Administrators must be able to create a catalog without any objects and edit it independently of the fields that reference it. Settings list the system tag catalog alongside ordinary catalogs. A tag rename or color change must preserve existing selections. Legacy imports skip tag objects and memberships.

Every single-choice or multiple-choice field, including pipeline stages and selectors, references a catalog. Publishing a new field without a selected catalog creates one with a lower camel case key and the localized singular object and field names separated by ` · `.

An administrator can choose an existing catalog or start a new one when creating a field. Both kinds of choice fields use the catalog editor in the field dialog. Changes to a shared catalog affect all its consumers. A per-field switch can allow users who may write that field to add a named option from the record card. Built-in lists and catalogs used for pipeline stages or selectors must reject this shortcut.

Administrators add an option with Enter or the plus button in the empty row below the list. The key locks on addition. Administrators can reorder the options and edit their colors, icons and names in the current interface language. When a Russian option lacks an English translation, the English interface displays words derived from the key. The Appearance selector previews text and tags in the dialog only.

Confirm removal from a catalog used by multiple fields and list the visible references. Removing a choice hides it in the fields while preserving its key in existing records. Reintroducing that key restores the selection with the current appearance unless the user has replaced the field value.

### Record views and stages in the Go backend

[Boards, calendars and dashboard widgets](architecture/GO_PRESENTATION.md) must use the same accessible selection as the record table. Users must be able to page a column or calendar source independently, move a card, reschedule an event and open the records behind a chart. Counts, reductions and activity must respect row and field visibility. All-day events must preserve calendar dates across time zones.

Each board must offer automatic and manual ordering across its columns. In automatic mode the browser must place a moved card immediately using the saved sort, then reconcile with the server. In manual mode users must be able to reorder cards within and between columns and retain that order after reopening the board. A failed move must restore the prior position. Leaving a column discards its manual position even when a user changes the status outside the board. Boards grouped by different fields must retain independent orders.

A card widget must be able to show a measure for the open record or for records linked to it. Losing a required link or permission must never turn a scoped query into an unrestricted one. Dynamic calendar filters must have consistent boundaries across viewers. Comparisons with the current instant must be independent of display time zones.

A [pipeline](architecture/GO_PIPELINES.md) must enforce the same transitions, required inputs and capacity limits for board moves, actions and API calls. The user must be able to preview a move, see time spent in a stage and reopen a finished card when permitted. A rejected or conflicting move must leave the record, history and follow-up work unchanged. One object can offer several independent pipelines. Each record follows the pipeline selected at creation. Users with history access must be able to compare transition counts and total and average time per stage by pipeline and period. Missing historical data must be apparent.

### Editing and selecting records in the Go backend

The editor and Go must agree on [international phone numbers](architecture/FIELD_VALUES_GO.md#international-phone-numbers) for records, drafts and contacts, including lists. Reject unknown calling codes and impossible lengths. A warning about an unfamiliar number range must allow saving.

A new record or related node must receive [configured defaults](architecture/FIELD_VALUES_GO.md#creation-defaults) for omitted inputs. Explicit clearing must preserve an empty value where allowed and report an error for a required field. A [draft](architecture/CALCULATIONS.md#private-draft-results) must expose authorized calculations for the proposed graph separately from user edits. Preview must leave persisted records untouched.

The [trash](architecture/RECORDS.md#trash-and-restoration) must be a separate section available from every workspace page. Users must be able to choose an object there, inspect deleted records and restore them according to their permissions. Permanent purge from the trash requires explicit administrator confirmation. A cascade is optional on each endpoint independently and off by default. A checked endpoint moves to the trash when deletion removes its last active peer in that relation. Ordinary unlinking does not trigger deletion. Restore the dependents of that removal together. An explicit edit to a single link supersedes a hidden reference. Replacing an active collection preserves its links to trashed members. The system must also [expire eligible trash](architecture/GO_JOBS.md#trash-retention) and preserve required references. A user must be able to change an explicit set of versioned records or [all matching records](architecture/RECORDS.md#selecting-and-changing-multiple-records) from a fixed selection. The user must know before submission whether a failure rolls back the entire command or can leave earlier pages committed.

### Tasks and resources in the Go backend

Roles must allow access to CRM, Tasks or both independently of object permissions. Manual actions and API keys require separate administrative grants for reading, creating and updating. A CRM record configured for root tasks must keep its schedule, deadline and outcome consistent with the linked task.

Users must be able to create a category of people, places or equipment directly in the task menu and see its resources in a list, timeline or calendar. The category maximum applies separately to each member. An individual limit can be lower. A person can have multiple roles with independent limits for ongoing work. A reservation requiring presence occupies that person's time across all roles, while concurrent ongoing work remains possible.

[Tasks](architecture/GO_TASKS.md) share the CRM record model. The task menu must separate built-in filters, personal lists, shared lists, CRM sources and resources. A user can choose the start of the week and customize list appearance. The global calendar filters task lists independently of scheduled CRM objects. Quick entry expands below the title in List and within eligible task board columns. Page alerts must float above the workspace without moving the content. Task and planning objects remain visible for administration. Their factory protection reserves ordinary use for dedicated screens and prevents exposing them as standalone CRM directories. Users with the applicable permissions must still be able to review and restore deleted tasks in Trash. Private lists must narrow access in every view. Scheduling must enforce hierarchy, dependency and board constraints across changes. A user can preview a coordinated edit and apply it against the original versions. Reminders, recurring occurrences and process events must survive restart without duplicating their effects.

[Resource reservations](architecture/GO_RESOURCES.md) must respect working windows, time zones, occupancy and capacity. The resource calendar must keep private occupancy details confidential. Updating a reservation and its linked task is atomic. Two concurrent requests cannot both claim the last available place.

When a scheduled task repeats, automatically reserve the resources required by its board for the next interval. If the required capacity is unavailable, create the occurrence in the planning backlog without an assigned interval.

### Background execution in the Go backend

Administrators must be able to inspect queue groups, add capacity without routing individual jobs and configure immediate or scheduled release for a group. A user who schedules a record change must be able to find it by name. Permission to schedule that change must be independent of permission to manage queues. Recurring jobs must use their group's existing queues. Accepted work, its owner and progress must survive a daemon restart. Ordinary record reads and writes remain synchronous. Import, export and explicitly requested background changes must process bounded batches under the initiating user's current record permissions. See [Go background jobs](architecture/GO_JOBS.md).

Redis is required for application service and private drafts. Retrying a completed command must never repeat its effects. [Response cleanup](architecture/GO_JOBS.md#receipt-cleanup-and-cancellation) may clear permanently inaccessible copies after a permissions revision. Preserve command keys, fingerprints and record history. Users must be able to cancel supported jobs while retaining batches already committed.

The browser must support [CSV and XLSX exchange](architecture/GO_JOBS_API.md#csv-and-xlsx-exchange) with column mapping, preview, permission checks and explicit creation. A [legacy configuration import](architecture/GO_LEGACY_IMPORT.md) must preserve the identity and relationships of selected compatible business records. Selective transfer requires explicit section choices when the archive also contains unsupported sections. A whole-system migration to a new installation must transfer the exported configuration and data while preserving the destination administrator's credentials. The administrator must be able to review conversion limits before applying. No import may implicitly replace accounts, credentials or access policies.

Administrators must be able to [transfer selected custom objects and records](architecture/RECORD_EXCHANGE.md#portable-configuration) between installations. Preview must identify dependencies, incompatible definitions and potential duplicates both in the destination and within the selection. Reusing an existing record must redirect incoming links to it and preserve its own field values. Creation must respect unique keys. Apply the reviewed changes atomically and reject stale decisions.

### Processes and integrations in the Go backend

Administrators must be able to edit and publish [processes](architecture/GO_WORKFLOWS.md) independently of runs already in progress. Administrators can delegate process editing, activation and button configuration separately. A user with permission to run a published button on the current record can start it with a single click when there are no inputs. Running a button requires no editor or queue management rights. Users can preview action inputs, start work on an object, record or selection, and answer assigned forms and approvals. Automatic starts, timers and manual retries must survive a restart and preserve completed work. Each continuation must respect the executor's current permissions. History must distinguish an uncertain external delivery from a confirmed outcome.

An integration must be able to discover [its authorized API](architecture/GO_OPENAPI.md), start published actions, invoke a bound process and receive [signed events](architecture/GO_WEBHOOKS.md) under its current permissions. Administrators must be able to rotate an API credential without replacing the integration user and revoke it without losing attribution. Retries must carry a stable delivery identity.

### File storage in the Go backend

Files, backups and logs must each have a primary destination and may have one parallel replica. All three can reuse any configured connection with isolated directories. With two destinations either successful write is sufficient once the missing copy is durably scheduled. Log the first failure and alert the administrator in the log after an unresolved hour. Access to upload and download must be authorized independently for each purpose. During Google Drive and Yandex Disk setup, a storage administrator must be able to browse nested folders, select a destination and create a folder using the provider credentials. See [file storage](architecture/GO_STORAGE.md) for the API, adapter and CLI contracts.

Both record APIs must support [file and image fields](architecture/GO_ATTACHMENTS.md). The browser must also support draft uploads, discussion files and personal avatars. Saving the owning resource binds its files atomically. An abandoned upload must expire without removing a saved file or a live draft attachment.

Users must be able to choose or drop files. An attachment field can accept one file or several. Reject an excessive selection in full before uploading any bytes and keep the previous value. Show drop feedback only for a file drag. The comment editor must keep its paperclip and accept files in place without losing the text, reply or previous attachments.

New bound files must be discoverable in [named provider folders](architecture/GO_STORAGE.md#record-file-layout) by object, record and attachment field. A record folder must follow CRM title changes. Keep the full record UUID in a private marker and append a short hexadecimal suffix to the title only when its folder name is occupied. The original image and its prepared sizes share a directory.

The browser API must support [expanding one attachment folder at a time](architecture/GO_ATTACHMENTS.md#expand-the-attachment-tree). Show image and file fields as folders, followed by accessible discussion files and relations. Enforce a finite depth, exclude cycles and recheck access along the selected path without walking unrelated branches. On request the server must count distinct accessible original files in the graph and visible tasks in the selected scope independently of pagination.

An object may define one [record image](architecture/GO_IMAGES.md#record-images-in-collections) for an avatar or cover. The server must verify the image data before sending it to file storage. Other files use ordinary attachments. Collections and relation pickers must return available avatars by default and covers on request, independently of the selected fields. A reader of an authorized relation label may see its permitted thumbnail even without access to the target record. This permission must never expose the original or a cover.

### Extensibility

The platform aims to evolve into a general-purpose environment for building business applications, combining no-code and low-code capabilities, external integrations, and programmatic extensibility.

Standard application scenarios should be implemented through platform configuration. For specialized use cases, the long-term direction includes documented programming interfaces and extension points that allow functionality to be added without modifying the platform's core source code.

### Consistency

Equivalent operations, mechanisms, and user interface elements must behave consistently across all areas of the application.

Only record cards use two-state fields. Filters, settings, workflow forms and other dialogs use administrative fields. Settings and administrative action buttons match the height of their fields. Complete, cancel and reopen buttons are one size smaller than ordinary interface buttons.

Button hints appear after one second of pointer hover. Tab and Shift+Tab skip the information icon on every field. Its hint appears immediately on hover and remains available as an accessible description of the control.

Compact record panels slide in and out. A panel opened at full size appears immediately. Expanding or collapsing an open card animates the change of size. These transitions respect reduced motion. The header uses a left-pointing sidebar icon for expansion and a right-pointing one for collapse. When permitted, the ellipsis immediately left of Close offers a red **Delete** command with a trash icon. Confirmation must identify whether the operation moves the record to the trash or archives it. The header has no generic processes and tasks menu.

An expanded card fills the work area. Administrators must be able to configure the actual rendered card in place without shifting its contents. Layout settings open from the avatar menu. The header offers Cancel and Save. Expanding and collapsing the same card must keep the editor and its unsaved changes in both sizes. Record controls remain usable. The pill tab strip adds tabs, ordinary sections, linear field sections, analytics and related tables through its plus menu. Users can reorder Main, other custom tabs and available service tabs together while the main block stays above them. Service tabs cannot be deleted. The main block and each section have an ellipsis on the right. The main block and field sections expose Visible fields in their context menus. Selected fields appear first with a white eye in dark mode or a black eye in light mode. Hidden fields follow with a neutral gray crossed eye. A toggle immediately updates the placement and list. The first unnamed fields tab defaults to Main. Reordering a tab keeps its content and selection indicator together. Administrators edit section titles and field captions in place. A caption keeps its original typography while being renamed. On hover or keyboard focus a field exposes its own vertical ellipsis for placement commands. Field controls and resize edges must leave the resting layout and spacing unchanged. Hiding a widget title keeps its menu accessible in the editor. The section menu offers Expanded on open for visible headings. Ordinary sections can mix tile rows and whole widgets such as record actions. Each linear, analytics or related table section has a single optional heading and its own menu. A new tile starts at half the compact row or a quarter of the expanded row, nominally 320 px. Shared boundaries align across rows and resizing one field can narrow its neighbor. Dragging a field shows the incoming and displaced fields in their destination formats. Passing through a section must keep the next target in place. Only the compatible block under the pointer offers a new row after a short hover, including an empty main block. A row is created by dropping a field below the existing content. Cancelling leaves the layout unchanged. Moving the last field out removes the empty row. Dragging by the grip at the left of a row previews the whole row in its new position. The object’s designated title field belongs exclusively to the card heading, including during creation. A visible title must appear there once, regardless of tab, layout or previous placement. Section editors must exclude it from field selection. Other fields may appear once per section across multiple sections or tabs. Each placement has its own presentation settings. All placements edit the same value. Moving or removing one must preserve the others.

The pipeline field appears below the tags. A creation draft shows the starting stage and potential transitions before actions become available on the saved card. Arrows follow pipeline order, including earlier nonterminal stages, the current stage and permitted branches. After reopening, the arrows must reflect the configured order again. Only the terminal actions appear above the arrows on the right, with captions configurable per pipeline. A terminal stage fills the strip and exposes reopening where permitted. The clock opens the visit history with time spent at each stage.

The rich text field keeps its background on hover. Formatting commands and the six-dot block handle appear only while editing. Users can move blocks with the pointer or keyboard.

A card with computed fields must preview calculated values while the user edits a supported input, including before blur and before saving a creation draft. Previewing a change must leave stored values and versions untouched. A response for older input must never replace a newer result.

When field validation rejects a record save, its editor must stay open with
the user's input intact. Identify each reported field, mark its control in
red, and explain what must be corrected. This applies to built-in and
administrator-defined rules. [Field validation](architecture/FIELD_RULES.md#validation-on-record-writes)

### Self-Hosting

The product must support deployment on the user's own infrastructure without mandatory dependencies on cloud services operated by the project developers.

### Data Ownership

Users must retain control over their data and system configuration, including the ability to back up, restore, and migrate their installations.

The [Go installation backup](OPERATIONS.md#backup-and-recovery) must preserve database state, drafts, configuration, file references and access settings. It must exclude all storage contents, including attachments, images and their derived sizes. Verify recovery in an isolated installation before reporting a successful backup.

The Go operator must be able to pause all application traffic and background work, wait for the daemon to release its database and cache connections, inspect its state and resume service. The pause must survive a restart and take precedence over installation. Clearing this installation's disposable caches must preserve drafts and durable data.

The installer must check whether a migration is needed and request it explicitly through the [operator interface](../mp-backend/README.md#migrations-and-maintenance). A failed migration must leave the application offline with a diagnostic and a way to retry manually.

### Security and Reliability

Configuration flexibility must not compromise data integrity, access restrictions, or system reliability.

### Browser sign-in

Opening `/` with a valid session takes the user directly to the workspace at `/crm`. A link to a specific CRM page keeps its internal destination through sign-in or first administrator setup, including the query and fragment. Users can sign out from the workspace. A fresh installation directs the visitor to first administrator registration. If the session check is unavailable, the user can retry it at the current address. The server independently checks access to each protected resource.

Sign-in, first administrator setup and invitation registration each offer “Remember me”, initially unchecked. Within each form, Tab visits editable fields in display order, then “Remember me”, the submit button and secondary actions. Fixed invitation values are skipped.

Password sign-in must limit consecutive failures per login and per client IP, including unknown logins. Operators can configure the thresholds and reset an IP. The browser must receive the remaining count for the last five attempts and the time left on a temporary restriction. Indefinite restrictions must indicate that manual intervention is required. The [password sign-in policy](architecture/AUTHENTICATION.md#password-sign-in-limits-in-go) specifies the default thresholds, escalation and recovery.

Active browser sessions must survive daemon restarts and loss of cached state. Each login has its own persistent session linked to the account, so ending one session leaves the others usable. Operators can select expiry from the latest activity or a fixed lifetime from sign-in. A configurable idle threshold is reserved for a future PIN check. The [session storage contract](ARCHITECTURE.md#durable-browser-sessions) specifies renewal and recovery.

Browser IAM must stop accepting cached credentials after detection of untrusted session storage. Session changes committed by other database clients must invalidate the affected cached state. A subscription gap requires reconciliation. Confirmed loss of the protected table must survive daemon restart as a recovery condition. Recovered credentials must not resurrect access that could have been revoked since a backup. See [durable browser sessions](ARCHITECTURE.md#durable-browser-sessions).

### Initial account registration

The Go backend must distinguish human, API and system identities through the hidden `User.userType` enum. Its values are `user`, `api` and `system`. Installation must create a `system` user for actions performed by the system.

Both registration forms use the full name, email address, username and password in this order. The username and email address must each be unique. Either identifies the same account at sign-in. An email invitation locks the recipient’s address. Older invitations issued to a username lock that username. See the [identity contract](architecture/IDENTITY.md#first-administrator).

Submitting either registration form must create the account and automatically attempt sign-in with the submitted username and password. If that sign-in fails, the user must be able to sign in normally without repeating registration or redeeming the invitation again. Only a confirmed session can open protected content. See the [browser entry flow](architecture/CLIENT_RUNTIME.md#entry-and-navigation).

An installation permits one registration without an invitation while setup has never been completed, no `User` of type `user` exists and there are no CRM business records. The check for business records excludes the `User` object, whose human accounts are checked separately. In particular, creating the built-in system user must leave initial registration available. The first successful uninvited registration creates a human administrator and closes initial setup in the same transaction. Deleting users or business records later must never reopen uninvited registration. All subsequent registrations require a valid invitation. The [web IAM contract](ARCHITECTURE.md#browser-and-integration-api-contracts) describes enforcement and current implementation status.

## Initial Product Scope

The initial implementation provides configurable objects and typed records, relations, access-controlled views and layouts, and tools for tasks and resource planning. Administrators can configure policies, calculations, actions, and workflows. Record exchange and configuration transfer serve different use cases and preserve the applicable access rules. [Architecture](ARCHITECTURE.md) describes the implemented contracts for each mechanism.

Documentation for each published version must identify its storage requirements and supported upgrade, backup, and recovery procedures. [Operations](OPERATIONS.md) describes those procedures. Planned capabilities are documented in the [roadmap](ROADMAP.md).
