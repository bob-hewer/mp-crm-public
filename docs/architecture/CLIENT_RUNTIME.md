# Client Runtime

## React development client

`mp-frontend/` contains the React and TypeScript browser client. It includes browser sign-in, registration and a protected development landing page. The [web IAM contract](../ARCHITECTURE.md#browser-and-integration-api-contracts) defines the entry states and credentials. The [browser access contract](../ARCHITECTURE.md#browser-access-and-frontend-development) describes how Caddy routes requests to Vite and Go.

### Entry and navigation

The [React entry point](../../mp-frontend/src/main.tsx) creates the TanStack Query client and Lingui instance once and makes them available to components through providers. React Router owns navigation. The client checks the web IAM entry state before showing protected content. For an authenticated user, the requested path, query and fragment remain in place. If sign-in or first administrator setup is required, the client retains the internal destination through the form flow. A directly opened login form has the landing page as its default destination. The API never accepts a return URL and never redirects a credential-bearing request. An unavailable IAM shows a retry action at the current address. Retrying a failed status check must not resubmit a password or repeat a registration.

Use `/register#invitationKey=<encoded-key>` for an invitation. A URL fragment does not travel in HTTP requests. The client removes the fragment from the address and submits the key only to the registration endpoint. Reloading after removal requires reopening the invitation. Registration creates the account, and a separate login establishes its session. Add future CRM screens inside the authenticated routes. Each data endpoint remains responsible for authorization.

The [IAM adapter](../../mp-frontend/src/iam.ts) sends requests to `/api/web/iam/` with same-origin credentials, disabled HTTP caching and redirect errors. Zod checks the entry state and the login challenge. Each explicit sign-in starts a fresh challenge. The login request carries its CSRF token. A successful sign-in refreshes the entry query before routing. The [router](../../mp-frontend/src/App.tsx) validates the internal destination and falls back to `/`. The authenticated routes currently provide a home page and a missing-page view.

The [authentication form](../../mp-frontend/src/AuthForm.tsx) uses required inputs, disables submission while busy and translates failures by status. The adapter exposes only the HTTP status of a failed request to this form. The Go API also supplies [sign-in limits](AUTHENTICATION.md#password-sign-in-limits-in-go). The current form does not display remaining attempts or a retry countdown.

[Lingui initialization](../../mp-frontend/src/i18n.ts) selects the first supported language in the browser's preference list by base language, with English as the fallback. Components look up message IDs in the [English and Russian catalogs](../../mp-frontend/resources/i18n/). Add interface text to both catalogs. Tailwind CSS runs through the [Vite plugin](../../mp-frontend/vite.config.ts) and the [shared stylesheet](../../mp-frontend/src/styles.css).

### Connecting feature screens

The [field and interaction reference](UI_COMPONENTS.md) describes intended behavior for CRM screens. These screens, a theme editor and a live subscription client are outside the current entry flow. Use the contracts below when connecting a feature.

| Client concern | Backend contract |
| --- | --- |
| Access and navigation | Use authorized [field projections](ACL.md#field-and-attribute-access) and [relation labels](RECORDS.md#relation-labels-and-navigation). A visible label can be returned without permission to open the linked record. |
| Lists and cards | Request only the needed [query fields](QUERY_API_GO.md), [images](GO_IMAGES.md) and [presentation data](GO_PRESENTATION.md). Reuse responses only for compatible identity, permissions and selection. |
| Form state | Keep incomplete text separate from parsed values and check the [editor schema and validation profile](FIELD_VALUES_GO.md#browser-editor) before a write. Preserve edits when a response arrives for an older version. |
| Refresh | Treat [WebSocket updates](LIVE_UPDATES.md#go-browser-protocol) as invalidations. Use an authorized read to reconcile the displayed record and any unsaved edits. |
| Appearance | The [theme API](PREFERENCES.md#browser-theme-in-go) separates instance values from per-account overrides. Browser language selection currently uses the local catalogs. |

### Libraries available to features

The following dependencies are installed. None of the widgets in this table is mounted on the landing page. The [package manifest](../../mp-frontend/package.json) records the exact direct versions, and the [pnpm lockfile](../../mp-frontend/pnpm-lock.yaml) pins their dependency tree.

| Area | Library and role |
| --- | --- |
| Interface | Base UI supplies accessible component primitives, Tabler Icons supplies React icons, and Motion handles animation. |
| Client state and forms | Zustand provides shared client state. React Hook Form manages form fields and submission. Its resolver connects Zod schemas to field validation. |
| Dates and phone numbers | React Datepicker provides the date control and date-fns handles date operations. React IMask supports input masks. React Phone Number Input provides the phone field and libphonenumber-js provides number parsing and validation. |
| Tables and layouts | TanStack Table models rows and columns. TanStack Virtual limits rendering to visible items. dnd-kit provides drag interactions, React Grid Layout arranges widgets, and React Resizable supplies resize handles. |
| Editors and collaboration | Tiptap provides rich text, with a collaboration extension for Yjs documents. Monaco Editor and its React wrapper support code editing. The client has no collaboration transport or persistence service. |
| Charts and diagrams | Recharts draws charts. React Flow displays node-and-edge diagrams and Dagre computes directed graph layouts. |
| Scheduling | FullCalendar Premium is available through the React and Scheduler packages. No calendar or license key is configured. Consult the [FullCalendar license terms](https://fullcalendar.io/license) when integrating a calendar. |

### Component development and verification

[Storybook](../../mp-frontend/.storybook/preview.tsx) renders component stories with the shared stylesheet and an English Lingui provider. [Vitest](../../mp-frontend/vitest.config.ts) and React Testing Library exercise entry routing, authentication, the landing page and locale selection in Happy DOM. [Playwright](../../mp-frontend/playwright.config.ts) exercises the entry decision, sign-in and return navigation in Chromium with controlled IAM responses. It can start a standalone Vite process or target an existing Compose origin to include Caddy in the check. See the [frontend guide](../../mp-frontend/README.md#checks) for commands.
