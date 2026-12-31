# Configuration

Choose the owner of a change before editing a file or sending a command. An installation includes several independently versioned resources. Saving one does not implicitly replace the others.

| Change | Owner and publication boundary |
| --- | --- |
| Database, Redis, HTTP origin, limits and process paths | The [configuration loader](../../mp-backend/internal/config) reads [environment settings](../../mp-backend/README.md#server-configuration-and-http) at startup. Restart the daemon after operator changes. [Administration → System](../ARCHITECTURE.md#installation-variables) checks application replacements and restarts services as needed. Leaving maintenance reuses the loaded settings. |
| Objects, fields, option catalogs, indexes, relation endpoints and pipelines | [Factory metadata and installation sources](GO_METADATA.md#definitions) compile to the accepted CRM catalog. [Factory protection](GO_METADATA.md#factory-protection) limits installation overrides. |
| Object policies and role grants | [Access policy authoring](ACL.md) uses the metadata publisher. Live memberships and the principal remain part of the authorization decision. |
| Shared editor layouts and saved criteria | [Layouts](LAYOUTS.md) and [record views](RECORD_VIEWS.md) have distinct endpoints, version checks and audiences. |
| Theme defaults and personal choices | [Preferences](PREFERENCES.md#browser-theme-in-go) keep installation and account documents with independent revisions. |
| Automation and storage | [Workflow publication](GO_WORKFLOWS.md#publish-a-process) promotes a process draft. [Storage administration](GO_STORAGE.md#administrator-web-api) manages connections, purposes and replicas. |

## Publishing metadata

Start with the [manager snapshot](GO_METADATA.md#saving-an-object). Keep its revision with the candidate. A preview checks the proposed definitions and references in memory. Publication checks compatibility with stored data and dependent layouts. Refresh and reconcile after a concurrent publication. An accepted [background plan](GO_SCHEMA_PLANS.md) can still be preparing a change while readers see the previous catalog. Read the resulting state before activating dependent controls.

A trusted operator can manage installation sources through the [metadata CLI](GO_CLI.md#metadata). Observe the [catalog migration procedure](GO_METADATA.md#postgresql-catalog-and-upgrade). Startup checks the [installation baseline](SCHEMA.md#installation-baseline-and-receipts). Use [explicit migration](GO_CLI.md#migrate) for a new installation or a pending installation change.

## Configuration transfer

[Portable configuration](RECORD_EXCHANGE.md#portable-configuration) supports exporting selected definitions and records to JSON, previewing a package and applying a verified plan. The receiving installation must supply the referenced platform facilities. The selective package includes related definitions and selected permissions. [Encrypted system transfer](RECORD_EXCHANGE.md#encrypted-system-transfer) also restores accounts, assignments, history, files and personal settings on a compatible installation.

The [configuration archive reader](GO_LEGACY_IMPORT.md) imports selected definitions and data from a version 1 ZIP. Inspect the available sections, preview the selected content and mappings, then apply those same bytes with the preview digest. Its format is input-only. A [whole-system migration](GO_LEGACY_IMPORT.md#whole-system-migration) requires an eligible archive and a fresh installation. Use [record exchange](RECORD_EXCHANGE.md) for tabular data and the [backup procedure](../../mp-backend/README.md#pausing-for-a-backup) for recovery.
