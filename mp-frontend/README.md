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

## Checks

```sh
pnpm typecheck
pnpm test
pnpm exec playwright install --with-deps chromium
pnpm test:e2e
```

The Chromium tests start a temporary Vite process. Navigation tests intercept IAM responses in the browser. They exercise the client without calling the Go service. The [expression tests](e2e/expressions.spec.ts) mount the same samples as Storybook in a [local fixture](e2e/expressions.tsx) with the real Monaco editor, worker, fonts and styles.

The [relation tests](e2e/relations.spec.ts) mount the [relation samples](e2e/relations.tsx) and check card links, suggestions, creation, selection, dismissal and dialog positioning with local data. The [Fields stories](src/ui/Fields.stories.tsx) include Relations for the link, badge and collection layouts and Restricted Relations for visible labels without card access. The [tag tests](e2e/relation-tags.spec.ts) check navigation and independent removal. The [collection tests](e2e/relation-collections.spec.ts) cover row editing, multiple selection, object colors and members with restricted access. The [polymorphic relation tests](e2e/polymorphic.spec.ts) cover type filters, menu dimensions, creation and paired writes for records with matching IDs. The [relation clearing tests](e2e/relation-clear.spec.ts) cover modal dismissal, delayed acknowledgements and versioned writes for simple and polymorphic links, tags and collections. The [field editing tests](e2e/field-edit.spec.ts) exercise Enter, Escape, focus changes and collection edits. They intercept browser PATCH requests for the saved-record fixture and serve test thumbnails through the same browser routes used by candidate lists and saved references.

Set `PLAYWRIGHT_BASE_URL` to the running project's URL to check application routes through Caddy. This mode still intercepts IAM responses and skips the isolated expression, field editing and relation tests because the development image excludes `e2e/`.
