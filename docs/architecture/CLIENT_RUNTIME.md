# Client Runtime

The [client entry point](../../app/client/src/bootstrap/main.ts) mounts Vue with Vue Router, Pinia, TanStack Vue Query and Nuxt UI. The [runtime composition root](../../app/client/src/bootstrap/runtime.ts) constructs the HTTP client, session coordinator and domain adapters. Components receive typed ports through Vue injection. Core modules provide cross-feature behavior and platform modules assemble domain workspaces and settings.

Vue Query owns remote data and its cancellation, retry and invalidation policy. Pinia owns selected UI state, and feature composables own transient editing state. The session coordinator retires old request epochs and closes live subscriptions on expiry, keeping responses and saved drafts tied to the correct session.

The [deployed-client check](../../app/client/src/core/ui/use-client-update.ts) shares one Vue Query observer per application runtime. It polls while the page is visible and connected. The application keeps a confirmed update prompt through session cache clearing, and its reload action uses the draft unload guard. [Revision stamping](../../app/client/build/client-revision.ts) runs in production builds and in Vite development sessions with hot module replacement disabled. When hot module replacement is enabled, Vite owns page updates and reloads.

Extend an existing port and its typed adapter when adding behavior that spans features. Route composition and guards are described in [navigation](NAVIGATION.md), and invalidation in [live updates](LIVE_UPDATES.md).

## Static architecture checks

`pnpm --dir app architecture:check` checks TypeScript and Vue sources in `app/client/src` and `app/modules`, including both SFC script blocks. The client CI static checks run this command. The Node contract fixtures exercise allowed and forbidden imports through the checker.

- Vite resolves imports with the client configuration and its plugins. Type-only imports can also resolve through the client TypeScript configuration. Plugin-generated imports must resolve and load successfully. File targets must exist inside the app workspace. For symlinked files, the checker applies layer rules to the original and real paths and uses the real path as the cycle graph identity.
- File dependencies follow the core, platform and optional-module boundaries. Client code cannot import server implementations. Generic core cannot import platform or optional modules. Platform areas cannot import other platform areas or optional modules, and optional modules cannot import platform areas. Imports into another optional module use its `client/public.ts` entry point. These rules also apply to type-only dependencies.
- Graphlib rejects cycles between checked source files through runtime imports, re-exports and dynamic imports with static specifiers. An `import type` or `export type` declaration still follows the layer rules and contributes no runtime edge.
- Separate source and package rules reserve Pinia for shell state and bootstrap, reject legacy React, NestJS and core contract imports, and require known Tabler icon identifiers. The checker also rejects invalid SFCs, raw HTML directives, type or lint bypass directives, explicit `any`, and direct `eval` or `Function` calls and construction.
