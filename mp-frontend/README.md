# React development client

See the [React client runtime](../docs/architecture/CLIENT_RUNTIME.md#react-development-client) for the frontend stack and the [browser access contract](../docs/ARCHITECTURE.md#browser-access-and-frontend-development) for ports, proxy routing and hot reload.

Frontend features must use the [web API](../docs/ARCHITECTURE.md#browser-and-integration-api-contracts) and must never fall back to integration endpoints. Follow the [Compose setup](../mp-backend/README.md#development-container)
to configure the root `.env`. From the repository root run
`bash scripts/dev/test-up.sh --build` and open the loopback address configured
by `HTTP_PORT`. Save a file under `mp-frontend/src/` to see the change.
Translations and public assets are also mounted from the checkout. The
container uses dependencies installed from the frontend lockfile. Rebuild
`web` after changing dependencies. Stop the project with
`bash scripts/dev/test-down.sh` (data volumes are retained).

For frontend-only work, use Node.js 26.14.0 and pnpm 12.26.0. Run the
following commands from `mp-frontend/`:

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open `http://localhost:3201`. Standalone Vite has no Go IAM provider. Use the same-origin Compose URL for API access. The client keeps the current URL and shows a retry action when IAM is unavailable. Start `pnpm storybook` to develop components
in isolation on port 6006.

## Component previews

**Workspace → Auth** contains **Login**, **Registration** and **Invitation**. They use the same layout as the entry page. **Login Warning**, **Login Locked** and **Login Blocked** show the remaining attempts, timed restriction and manual reset states. Set `retryAfterSeconds` on **Login Locked** to preview a different duration. To compare backgrounds, set the Storybook `ornament` argument to `dots`, `waves`, `cubes`, `orbits`, `fans` or `links`. Set `failure` to simulate a service error. Each form validates locally. Submit sample values to preview success. The examples never send credentials or save account settings.

The registration previews collect a full name, email, username and password. The invitation email is a static value with a lock. The connected [registration flow](../docs/architecture/CLIENT_RUNTIME.md#entry-and-navigation) uses the current IAM contract.

Open **Workspace → Shell → Russian** or **English** for the [workspace preview](../docs/architecture/NAVIGATION.md#storybook-workspace). Drag the menu edge or focus it and use the arrow keys. Enter toggles the compact column. Search for `студия` or `studio` in Deals to compare both result groups. The lower-right button opens the movable settings panel. Copy the settings before reloading the story.

Open **Components → Records** in Storybook to switch between table, list, kanban and gallery views. Sort the table by column or drag kanban cards between and within columns. **Components → Feedback** includes notifications, dialogs, field messages and a locally validated form.

In **Components → Records → List**, choose one or two lines per row, group by stage, client or owner and turn hierarchy on or off independently. A child whose parent belongs to another group appears at the top level of its own group. Clear grouping to see the full tree. Click the counter under the checkbox to expand or collapse a branch in the two-line layout. The completed count is optional.

Drag a row to the highlighted slot. To nest the row, hold it over an eligible parent for half a second and release when the parent highlights. With the row focused, press Space to pick up or drop and Escape to cancel. Up and Down step through siblings or jump between groups. Hold Shift with Up or Down to adjust the position inside a group. In hierarchy mode, Left promotes a row and Right nests it under the previous sibling.

**Foundations → Fields** presents card fields in view and edit modes. **Foundations → Admin Fields** keeps editors active and includes expressions and substitutions. In either set, open **Linear** for compact single-line groups or switch layouts in the preview. The tiled set also includes multiline entries, rich text, collections, attachments and both presentations of the main image. Changes in these previews stay local.

**Components → Rich Text** opens a full-height Tiptap editor. Type `/` at the start of a paragraph to select a block. Choose with arrows and Enter or click a command. Escape closes the menu. The toolbar and counters stay in view when the document scrolls.

## Checks

```sh
pnpm typecheck
pnpm test
pnpm exec playwright install --with-deps chromium
pnpm test:e2e
```

The Chromium tests start a temporary Vite process. Navigation tests intercept IAM responses in the browser. They exercise the client without calling the Go service. The [expression tests](e2e/expressions.spec.ts) mount the same samples as Storybook in a [local fixture](e2e/expressions.tsx) with the real Monaco editor, worker, fonts and styles.

The [relation tests](e2e/relations.spec.ts) mount the [relation samples](e2e/relations.tsx) and check card links, suggestions, creation, selection, dismissal and dialog positioning with local data. The [Fields stories](src/ui/Fields.stories.tsx) include Relations for the link, badge and collection layouts and Restricted Relations for visible labels without card access. The [tag tests](e2e/relation-tags.spec.ts) check navigation and independent removal. The [collection tests](e2e/relation-collections.spec.ts) cover row editing, multiple selection, object colors and members with restricted access. The [polymorphic relation tests](e2e/polymorphic.spec.ts) cover type filters, menu dimensions, creation and paired writes for records with matching IDs. The [relation clearing tests](e2e/relation-clear.spec.ts) cover modal dismissal, delayed acknowledgements and versioned writes for simple and polymorphic links, tags and collections. The [field editing tests](e2e/field-edit.spec.ts) exercise Enter, Escape, focus changes and collection edits. They intercept browser PATCH requests for the saved-record fixture and serve test thumbnails through the same browser routes used by candidate lists and saved references.

The [live record tests](e2e/record-live.spec.ts) control the order of WebSocket frames and HTTP responses in Chromium. They exercise pending edits, stale acknowledgements, access changes, disconnects and a table with 25,000 rows and 60 columns. They use the isolated Vite fixture. The [live components](../docs/architecture/CLIENT_RUNTIME.md#live-records-in-react) connect to the browser API when mounted with an authenticated session.

The [workspace tests](e2e/shell.spec.ts) cover switching sections, resizing, search, breadcrumbs and theme settings. The [calendar tests](e2e/calendar.spec.ts) exercise the keyboard picker, date and time ranges, and duration masks. The [phone tests](e2e/phone.spec.ts) cover international typing, paste, the separate country code, caret position after formatting, length errors and range warnings in phones and contacts. The [components fixture](e2e/components.tsx) renders the same previews used in Storybook. Its [browser checks](e2e/components.spec.ts) cover editing, local files, settings, indicators, validation and gallery layout. The [kanban](e2e/kanban.spec.ts) and [list](e2e/list.spec.ts) checks exercise drag and drop with a pointer and keyboard. Browser tests also cover [cover formats](e2e/cover.spec.ts), [layouts and administrative mode](e2e/field-layout.spec.ts), [clear and copy](e2e/field-clear.spec.ts), [linear selections](e2e/linear-relations.spec.ts), [number, currency, email and URL checks](e2e/field-validation.spec.ts), [hierarchy](e2e/outline-list.spec.ts) and the [rich text editor](e2e/rich-text.spec.ts).

Set `PLAYWRIGHT_BASE_URL` to the running project's URL to check application routes through Caddy. The navigation fixtures in `auth.spec.ts` and `home.spec.ts` still intercept IAM responses. The isolated component and editor tests are skipped because the development image excludes `e2e/`.

The [live sign-in test](e2e/auth-live.spec.ts) uses an existing test account and real Go endpoints without request interception. Run it against an isolated development instance with `PLAYWRIGHT_BASE_URL` set to `http://localhost:<port>` and supply `MPCRM_E2E_LOGIN` and `MPCRM_E2E_PASSWORD` through the local environment. Execute `pnpm test:e2e e2e/auth-live.spec.ts` from this directory. The test checks the default session cookie and the expiry of a remembered session. It verifies the account shown after login, session continuity across a reload and the return to login after signing out and reloading. Without the local URL and both credentials this test is skipped.
