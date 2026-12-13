# Navigation

## Entry and route ownership

[React Router](../../mp-frontend/src/App.tsx) owns sign-in, registration, the authenticated landing page and the fallback for unknown routes. See [the client entry flow](CLIENT_RUNTIME.md#entry-and-navigation) for session discovery, internal return paths, invitations and recovery on temporary failure. The following CRM destinations describe how to apply the available APIs as screens are added.

## Building the workspace

1. Load the [authorized object catalog](QUERY_API_GO.md#object-catalog-and-row-actions) through `GET /api/web/records`. Build the ordinary object menu from `items` with `navigation:true`. Key entries by `object` and use the label where present. Skip field schemas and counts until a destination needs them.
2. Keep navigation eligibility independent of relation eligibility. For example, `User` can appear in relation controls with `navigation:false`. Use [the returned link decision](RECORDS.md#relation-labels-and-navigation) for each related item. Display a closed item's permitted name and thumbnail without a clickable destination.
3. For an object page, resolve the [selected view](RECORD_VIEWS.md) and request the [table data](TABLES.md). Use the dedicated [task workspace](GO_TASKS.md#browser-workspace) and [global search](QUERY_API_GO.md#global-search) contracts for those destinations.
4. Open a [card](RECORD_CARDS.md) by object and UUID. Recheck access at the destination. A previously displayed route, menu item or action can outlive a permission change. Refresh the affected catalog or controls after an access error.

## Planned shell behavior

The shell will own the sidebar, account controls, search and breadcrumbs. Store an internal destination independently of its translated label. Preserve the originating workspace and any unresolved edits when opening a nested record.

The object catalog is a flat list. Shared folder order, authored links and personal expansion state need distinct ownership when sidebar editing is introduced. In a tree editor, distinguish placement before or after an item from nesting inside a folder or moving to the root. Delay nesting during pointer movement so a user can drag across a folder. A personal collapse should leave shared placement unchanged.
