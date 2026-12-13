# Cache

## Redis ownership

The [application](../../mp-backend/internal/app/services.go) opens authenticated Redis and PostgreSQL connections when activating the CRM. A cache miss and the loss of a draft have different consequences. Check the owner of the data before clearing anything.

| Data | Authority and key scope | Behavior on loss or change |
| --- | --- | --- |
| [Browser session copies](../../mp-backend/internal/redis/sessions.go) | PostgreSQL holds each session. Redis keys contain an installation identifier, a fresh generation for this activation and a session digest. Entries expire at the committed deadline. | Ordinary misses can fall back to PostgreSQL. Reconciliation rebuilds the generation from durable sessions without extending their lifetime. The [browser account check](../../mp-backend/internal/app/http.go) verifies current account and session status even on a hit. |
| [Theme preferences](PREFERENCES.md#persistence-and-server-cache) | PostgreSQL owns instance and personal documents. The [cache](../../mp-backend/internal/redis/preferences.go) keys each copy by installation, section, subject, revision and content digest. | The current database snapshot determines which keys qualify. A new revision makes the former key ineligible immediately. Missing or invalid payloads can be read from PostgreSQL. |
| [Private creation drafts](RECORDS.md#editing-a-server-side-draft) | Redis owns the accepted input, revision and temporary command state. The [store](../../mp-backend/internal/redis/draft_store.go) uses the configured database endpoint and owner to isolate forms across restarts. | Loss discards unsaved work. The draft's expiry continues during maintenance. PostgreSQL separately holds [generated reservations](GO_GENERATED_VALUES.md) and receipts for committed saves. |

A successful Redis probe establishes connectivity. It cannot certify session reconciliation, grant access or prove that a private form exists. See [durable browser sessions](../ARCHITECTURE.md#durable-browser-sessions) for availability during recovery.

## Operator control

Run [`mpcrm cache clear`](GO_CLI.md#cache-clear) during manual maintenance. The [sweep](../../mp-backend/internal/redis/cache.go) scans the installation prefixes for sessions and preferences across generations. It unlinks at most 256 keys per operation and reports actual removals. A failed sweep may leave some eligible entries. Repeat it while paused. A full database flush would also destroy accepted drafts. The [isolation test](../../mp-backend/internal/redis/cache_test.go) checks drafts, receipts and unrelated namespaces.

## Request and browser reuse

The [published catalog](GO_METADATA.md) holds definitions in process. Publication changes the active snapshot. A Redis sweep does not publish definitions, apply a schema change or refresh a browser tab.

* Revalidate the precise authorized [schema or layout](LAYOUTS.md#publication-and-caching) before reusing its body. A record version cannot validate a schema.
* Keep projected [relation and calculation data](QUERIES.md#related-values-and-cache-lifetime) within its authorized read. A changed target can alter what a reader sees without advancing the source record.
* Follow the [presentation scope](GO_PRESENTATION.md#shared-selection-and-invalidation) for results that carry one. Invalidate data after a gap in live delivery or a change of identity or permissions.
