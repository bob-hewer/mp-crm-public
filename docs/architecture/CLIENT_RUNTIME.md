# Client Runtime

The [client entry point](../../app/client/src/bootstrap/main.ts) mounts Vue with Vue Router, Pinia, TanStack Vue Query and Nuxt UI. The [runtime composition root](../../app/client/src/bootstrap/runtime.ts) constructs the HTTP client, session coordinator and domain adapters. Components receive typed ports through Vue injection. Core modules provide cross-feature behavior and platform modules assemble domain workspaces and settings.

Vue Query owns remote data and its cancellation, retry and invalidation policy. Pinia owns selected UI state, and feature composables own transient editing state. The session coordinator retires old request epochs and closes live subscriptions on expiry, keeping responses and saved drafts tied to the correct session.

The [deployed-client check](../../app/client/src/core/ui/use-client-update.ts) shares one Vue Query observer per application runtime. It polls while the page is visible and connected. The application keeps a confirmed update prompt through session cache clearing, and its reload action uses the draft unload guard.

Extend an existing port and its typed adapter when adding behavior that spans features. Route composition and guards are described in [navigation](NAVIGATION.md), and invalidation in [live updates](LIVE_UPDATES.md).
