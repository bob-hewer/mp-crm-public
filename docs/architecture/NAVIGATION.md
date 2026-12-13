# Navigation

## Entry and route ownership

[React Router](../../mp-frontend/src/App.tsx) owns sign-in, registration, the authenticated landing page and the fallback for unknown routes. See [the client entry flow](CLIENT_RUNTIME.md#entry-and-navigation) for session discovery, internal return paths, invitations and recovery on temporary failure. The following CRM destinations describe how to apply the available APIs as screens are added.

## Building the workspace

1. Load the [authorized object catalog](QUERY_API_GO.md#object-catalog-and-row-actions) through `GET /api/web/records`. Build the ordinary object menu from `items` with `navigation:true`. Key entries by `object` and use the label where present. Skip field schemas and counts until a destination needs them.
2. Keep navigation eligibility independent of relation eligibility. For example, `User` can appear in relation controls with `navigation:false`. Use [the returned link decision](RECORDS.md#relation-labels-and-navigation) for each related item. Display a closed item's permitted name and thumbnail without a clickable destination.
3. For an object page, resolve the [selected view](RECORD_VIEWS.md) and load the appropriate projection for the [table](TABLES.md) or [other presentation](RECORD_VIEWS.md#other-projections). Use the dedicated [task workspace](GO_TASKS.md#browser-workspace) and [global search](QUERY_API_GO.md#global-search) contracts for those destinations.
4. Open a [card](RECORD_CARDS.md) by object and UUID. Recheck access at the destination. A previously displayed route, menu item or action can outlive a permission change. Refresh the affected catalog or controls after an access error.

## Storybook workspace

The Russian and English [Workspace/Shell stories](../../mp-frontend/src/ui/shell/Shell.stories.tsx) exercise the shell in isolation. [ShellPreview](../../mp-frontend/src/ui/shell/ShellPreview.tsx) owns navigation by object key and sample record ID. It uses local fixtures for CRM objects, task lists, calendar sources and service popovers. The story is outside application routes and makes no CRM requests.

The logo height matches the section rail width. Square section buttons fill that width as it changes unless a smaller button size is selected. The adjacent menu changes with the section. Its button, keyboard separator and drag handle all switch between a compact column and a resizable menu. Collapsing preserves the expanded width. At widths below 48rem the [menu](../../mp-frontend/src/ui/shell/ShellSidebar.tsx) starts compact. Expanding it overlays the workspace until the user chooses a destination, dismisses the overlay or presses Escape. Calendar checkboxes filter the sample events. React Aria breadcrumbs identify the destination, with the current item serving as the page heading.

[Search](../../mp-frontend/src/ui/shell/ShellSearch.tsx) uses a Base UI combobox in both menu states. It shows up to five matches in the current object, then up to five from other objects. Each nonempty group can open all its matches. A scoped results view keeps the exact query and object context. The search implementation is local to the preview.

The header keeps its configured height, including its bottom border. Its side padding is independent of the workspace padding. By default the table starts directly below the header and spans the workspace from edge to edge. It uses local rows. The [live table](CLIENT_RUNTIME.md#live-records-in-react) has a separate host contract.

The [floating settings panel](../../mp-frontend/src/ui/shell/ShellSettings.tsx) edits shared dimensions and separate Tailwind colors for each theme. The [token adapter](../../mp-frontend/src/ui/shell/shell-theme.ts) keeps buttons and icons within the chosen panel sizes. Dimensions and the simulated system update stay local to the mounted story. Enabling updates adds a download icon that opens sample release notes.

The Colors tab assigns palettes to three roles in the selected theme. Neutral supplies backgrounds, text, borders and hover shades. Primary supplies the main accents, including links, the current breadcrumb, control indicators and sorting. Secondary highlights the selected menu item and search results. The section rail starts with a fixed slate palette in both themes.

Choose a role and a shade for each element or state. Changing Primary from blue to teal updates a Primary 600 logo and a Primary 500 breadcrumb together, preserving their different shades. Choosing a palette by name fixes that element to the palette. White and black stay constant across palettes. Explicit status and object colors keep their meaning.

The [shared preview draft](../../mp-frontend/src/ui/preview-theme.ts) stores both themes' roles and bindings in local browser storage and synchronizes them across Storybook tabs on the same origin. Reset clears the draft. Copy all exports the dimensions, roles, bindings and resolved colors for both themes as JSON. This draft is independent of account preferences.

## Planned shell behavior

The shell will own the sidebar, account controls, search and breadcrumbs. The system update indicator will use release information from GitHub Releases. Store an internal destination independently of its translated label. Preserve the originating workspace and any unresolved edits when opening a nested record.

The object catalog is a flat list. Shared folder order, authored links and personal expansion state need distinct ownership when sidebar editing is introduced. In a tree editor, distinguish placement before or after an item from nesting inside a folder or moving to the root. Delay nesting during pointer movement so a user can drag across a folder. A personal collapse should leave shared placement unchanged.
