# Navigation

## Entry and route ownership

[React Router](../../mp-frontend/src/App.tsx) owns sign-in, registration, password reset, protected CRM routes and the fallback for unknown routes. For an authenticated user, `/` opens `/crm` directly. See [the client entry flow](CLIENT_RUNTIME.md#entry-and-navigation) for session discovery, internal return paths, invitations and recovery on temporary failure. The [route table](../../mp-frontend/README.md#connected-routes) lists the supported addresses.

The CRM subtree is scoped to the signed-in subject. [Workspace](../../mp-frontend/src/workspace/Workspace.tsx) keeps the object page mounted while a card is open. The compact panel and the expanded card share a route.

The application and [Storybook](#storybook-workspace) share the [section rail and header](../../mp-frontend/src/ui/shell/ShellChrome.tsx), [sidebar](../../mp-frontend/src/ui/shell/ShellSidebar.tsx), [search control](CLIENT_RUNTIME.md#search-favorites-and-notifications) and [view tabs](RECORD_VIEWS.md#connected-workspace). The connected workspace supplies session data and permitted actions. Sample identities, local view definitions and layout controls belong to the preview.

The rail switches between available sections for CRM, tasks and calendar. Its lower actions include help, trash and settings. The sidebar groups destinations by category within the selected section. Drag its right edge to resize it. Double-click the separator or press Enter on it to collapse or expand the menu. Left and Right Arrow adjust its width. Below 48rem the menu starts compact and expands over the workspace.

The header keeps [global search and notifications](CLIENT_RUNTIME.md#search-favorites-and-notifications) beside the account avatar at the right edge, independently of the sidebar and the active record. The avatar opens the [account menu](CLIENT_RUNTIME.md#entry-and-navigation) with Profile, theme, language and Sign out. The menu uses the header background and an elevated surface for the switch tracks in both themes. Commands for the current list belong to the [view tabs](RECORD_VIEWS.md#connected-workspace).

The workspace and entry theme responses both identify the administrator. The workspace can therefore display the CRM section before the theme finishes loading. The [module grants](PREFERENCES.md#delegated-workspace-actions) determine which sections are available. At `/crm` and on the first visit to CRM, open the first visible CRM object. If the menu is empty or all its objects are hidden, open [Home](GO_PRESENTATION.md#dashboard-datasets-and-table-totals) at `/crm/dashboard`. On an empty tab, administrators can go directly to object settings and archive import. With access only to Tasks, the entry route opens the inbox or the first available planning destination. Redirects preserve the query and fragment.

Each API operation checks its own [access policy](ACL.md). The settings route offers object configuration even when the catalog has no visible entries. The [object manager](GO_METADATA.md#browser-object-builder) uses `/crm/settings` for the directory, `/crm/settings/new` for creation and `/crm/settings/:object` for editing. A successful publication invalidates cached projections and opens the object. Archiving an object or transferring definitions returns to the directory.

The trash button opens the last available trash destination or `/crm/trash` on first use. The [overview](../../mp-frontend/src/workspace/TrashOverview.tsx) shows the [counts of deleted records](RECORDS.md#trash-and-restoration) by object. The sidebar lists readable objects from the authorized catalog, grouped by module, including empty destinations. User accounts have no trash. Choose an object to open `/crm/trash/:object`. The earlier `/crm/:object/trash` address redirects to the same destination.

## Returning to a section

The rail keeps a [destination](../../mp-frontend/src/workspace/section-destinations.ts) per section. The active URL still controls direct links, reloads and Back or Forward. Switching sections resolves the last destination against the current object catalog and module grants, falling back to the section entry when unavailable. Individual records, task lists and subpages still check access on entry. Clicking the active section goes to its starting page. An incidental card opened from the calendar, a task list, search or a relation does not replace the target section's previous destination.

The [workspace state hook](../../mp-frontend/src/workspace/workspace-state.ts) stores validated selections in session storage scoped to the signed-in subject and browser tab. It writes when a selection changes, so reload does not depend on an unload request. Blocked storage falls back to memory while the workspace stays mounted. Internal tabs, calendar dates and task timelines have separate keys by destination. Server preferences continue to own shared and personal defaults. A pending calendar checkbox selection can cover a delayed preference write only if the server still reports a known earlier selection. A different server selection wins.

The store holds navigation identifiers and display choices. It excludes unsaved forms, record contents, search terms and grants. Reopening an editor reloads the authorized server version. The usual draft guard still applies.

## Building the workspace

1. Load the [authorized object catalog](QUERY_API_GO.md#object-catalog-and-row-actions) through `GET /api/web/records`. Build the ordinary object menu from `items` with `navigation:true`. Key entries by `object` and use the label where present. Skip field schemas and counts until a destination needs them.
2. Keep navigation eligibility independent of relation eligibility. For example, `User` can appear in relation controls with `navigation:false`. Use [the returned link decision](RECORDS.md#relation-labels-and-navigation) for each related item. Display a closed item's permitted name and thumbnail without a clickable destination.
3. For an object page, resolve the [selected view](RECORD_VIEWS.md) and load the appropriate projection for the [table](TABLES.md) or [other presentation](RECORD_VIEWS.md#other-projections). Use the dedicated [task workspace](GO_TASKS.md#browser-workspace) and [global search](QUERY_API_GO.md#global-search) contracts for those destinations.
4. Open a [card](RECORD_CARDS.md) by object and UUID. Recheck access at the destination. A previously displayed route, menu item or action can outlive a permission change. Refresh the affected catalog or controls after an access error.

## Shared CRM menu

The [menu editor](../../mp-frontend/src/workspace/Navigation.tsx) opens at `/crm/navigation` from administration or the CRM sidebar. The editor requires the workspace administration grant. The [workspace preferences](PREFERENCES.md) store the shared order and each user's disclosure state in separate layers. These settings organize navigation only. They do not grant access to an object, record or administration page.

* `workspace.values.navigation` is an ordered array. Every item has an `id`, a `kind` and a nullable `parentId`. A section starts a new group at the top level. A folder has a label, icon and color. Only object and link items can belong to a folder. The order of siblings follows the array. Removing a folder promotes its children in place.
* Each CRM object has one position, identified by `object-` followed by its technical key. An object entry stores `objectKey` and optionally `hidden: true` after removal from the menu. The [projection](../../mp-frontend/src/workspace/navigation.ts) resolves captions, icons, colors and eligibility against the current authorized catalog. An unavailable object retains its place in storage. Empty folders are omitted. New eligible objects without a stored position appear at the end. Clearing the setting restores the catalog order.
* A link has a label and target. Internal destinations are limited to recognized CRM sections and authorized object lists. Public HTTP, HTTPS, mail and telephone links can include a query or fragment. URLs with embedded credentials are rejected. The workspace document is shared, so treat folder names, section names, object keys and link contents as visible to all workspace users. Do not enter credentials, private addresses or links granting access.
* `personal.values.sidebarFolders` maps folder IDs to booleans. A folder opens by default if it contains the current object. An explicit personal choice takes precedence. Toggling a folder writes only the personal layer using both observed revisions.

The [sortable outline](../../mp-frontend/src/ui/records/SortableOutline.tsx) previews placement between siblings. Holding the pointer over a valid folder previews nesting after a delay. A keyboard user can start or finish a move with Space, change placement with the arrow keys and cancel with Escape. The edit form also selects a parent directly. The shared menu is saved explicitly using the observed workspace revision. A conflict leaves the local draft visible and requires reloading before another save. Unknown formats fall back to the catalog without writing over stored data. Resetting the shared menu requires confirmation.

## Storybook workspace

The Russian and English [Workspace/Shell stories](../../mp-frontend/src/ui/shell/Shell.stories.tsx) exercise the shell in isolation. [ShellPreview](../../mp-frontend/src/ui/shell/ShellPreview.tsx) owns navigation by object key and sample record ID. It uses local fixtures for CRM objects, task lists, calendar sources and service popovers. The story is outside application routes and makes no CRM requests.

The logo height matches the section rail width. Square section buttons fill that width as it changes unless a smaller button size is selected. The [shared sidebar](#entry-and-route-ownership) preserves its expanded width when collapsed. The Calendar section and object tabs use the same [FullCalendar views](RECORD_VIEWS.md#workspace-preview). In the Calendar section each event shows its source. Sidebar checkboxes filter these sources. React Aria breadcrumbs identify the destination, with the current item serving as the page heading.

The story supplies local records to the [shared search control](../../mp-frontend/src/ui/shell/ShellSearch.tsx). Its results view keeps the exact query and object context. The application uses [authorized title matches](CLIENT_RUNTIME.md#search-favorites-and-notifications).

Chats sit on the section rail between the optional updates button and Help. The header keeps its configured height, including its bottom border. Its side padding is independent of the workspace padding. Profile opens a demo identity picker. Sign out and the [import and export buttons](../../mp-frontend/src/ui/shell/ShellActions.tsx) report commands to Storybook. Create opens a local form. A new sample row lasts until the story unmounts.

On an object or task list, [view tabs](RECORD_VIEWS.md#workspace-preview) appear directly below the header. Underlines indicate hover and selection. Tabs sit flush by default. Each tab has equal horizontal padding. The active tab's [ellipsis button](UI_COMPONENTS.md#local-icons) overlays the trailing padding so showing the button leaves the label in place. Search results, cards and the separate calendar section have their own content. The table spans the workspace from edge to edge by default. The [live table](CLIENT_RUNTIME.md#live-records-in-react) has a separate host contract.

The [floating settings panel](../../mp-frontend/src/ui/shell/ShellSettings.tsx) groups both Sizes and Colors by area. The Tabs category controls the view bar height, gutter, horizontal padding, gap, icon size, underline thickness and the colors of the bar and tab states. Dimensions apply to both themes. Colors are independent. The [token adapter](../../mp-frontend/src/ui/shell/shell-theme.ts) keeps buttons and icons within the chosen panel sizes. Dimensions and the simulated system update stay local to the mounted story. Enabling updates adds a download icon that opens sample release notes.

The Colors tab assigns palettes to three roles in the selected theme. Neutral supplies backgrounds, text, borders and hover shades. Its default palette is Neutral in the light theme and Slate in the dark theme. Primary supplies the main accents, including links, the current breadcrumb, control indicators and sorting. Secondary highlights the selected menu item and search results. The section rail starts with a fixed slate palette in both themes.

Choose a role and a shade for each element or state. Changing Primary from blue to teal updates a Primary 600 logo and a Primary 500 breadcrumb together, preserving their different shades. Choosing a palette by name fixes that element to the palette. White and black stay constant across palettes. Explicit status and object colors keep their meaning.

The [shared preview draft](../../mp-frontend/src/ui/preview-theme.ts) stores both themes' roles and bindings in local browser storage and synchronizes them across Storybook tabs on the same origin. Reset clears the palette draft and restores the default layout dimensions. View definitions stay intact. Copy all exports the dimensions, roles, bindings and resolved colors for both themes as JSON. This draft is independent of account preferences.

## Planned shell behavior

The system update indicator will use release information from GitHub Releases. Store an internal destination independently of its translated label. Preserve the originating workspace and any unresolved edits when opening a nested record.
