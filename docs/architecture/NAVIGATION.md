# Navigation

[Route names and paths](../../app/client/src/core/routing/routes.ts) define login, CRM, tasks, calendar, record, trash and settings destinations. The [router](../../app/client/src/bootstrap/router.ts) restores the session, checks workspace and administrative capabilities, and prepares live data for the destination. Compatibility redirects preserve recognized older settings links.

[Application shell](../../app/client/src/core/shell) components own the sidebar, account controls, breadcrumbs and search. Server-facing navigation is derived from published navigation settings and effective access. Task lists add their own tree and placement state. Sidebar authoring stages shared changes through configuration, while personal collapse and folder state use [preferences](PREFERENCES.md).

Sidebar authoring uses the [shared pointer adapter](UI_COMPONENTS.md#pointer-drag). Navigation owns the before, after, inside and root destinations, the delay for nesting inside a folder, and the placement rules for sections and links. An accepted placement updates the configuration draft for publication.

Use named routes for internal links. The router and access checks determine whether a destination is reachable. Shell navigation acts on those contracts.
