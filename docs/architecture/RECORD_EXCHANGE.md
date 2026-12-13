# Record Exchange

Choose the exchange operation by the data to transfer and by the point at which the receiver needs an atomic result. The browser sends the source file to the server for parsing. Background jobs run under the initiating user's current record permissions.

| Input or output | Entry point under `/api/web` | Commit boundary |
| --- | --- | --- |
| New rows in JSON or NDJSON | [`POST /jobs/imports`](GO_JOBS_API.md#bulk-imports-and-exports) | The worker creates a page at a time. NDJSON permits a stream larger than one JSON request. |
| New rows in CSV or XLSX | [`POST /jobs/imports/preview` and `/apply`](GO_JOBS_API.md#csv-and-xlsx-exchange) | Application publishes any requested compatible fields and enqueues the job atomically. Each later page commits independently. |
| Readable records as JSON | [`POST /jobs/exports`](GO_JOBS_API.md#bulk-imports-and-exports) | The owner retrieves completed pages through `GET /jobs/{id}/result`. |
| Readable records as CSV or XLSX | [`POST /jobs/exports/file`](GO_JOBS_API.md#export-a-selection) | The worker checks the selected versions. Download rechecks all pages before sending the file. |
| Compatible sections of a configuration ZIP, optionally including linked records | [`POST /admin/imports/legacy/sections`, `/preview` and `/apply`](GO_LEGACY_IMPORT.md) | The adapter submits the definitions and record graph to a single synchronous publication transaction. This archive format is accepted for import only. |

## Interactive exchange

For a worksheet import, preview the original bytes with the selected format. Map source columns to writable fields and preview the mapping. The server validates conversions and resolves authorized references. Submit the same bytes and mapping with the preview digest and a stable idempotency key. A stale digest requires a new preview. The [file contract](GO_JOBS_API.md#apply-and-track-progress) defines upload limits, progress and how to resume after a rejected page.

For a worksheet export, select explicit IDs, a one-use selection, query criteria or the complete readable object. A projected relation label is display text. A protected or inaccessible value can be blank. A spreadsheet alone cannot reconstruct a graph of identities and relationships. A download can become unavailable if current records or grants differ from the processed result.

Follow the returned `Location` for a queued command. Report the committed count if the job fails or is canceled. An earlier committed page remains in the database. Use [versioned record commands](RECORDS.md#saving-a-draft-graph) or [integration upsert](RECORDS.md#integration-intake) for updates to existing records.

The [configuration adapter](../../mp-backend/internal/core/transfer) translates compatible archive rows into the [ordinary graph writer](../../mp-backend/internal/postgres/transfer.go). It can preserve source UUIDs and resolve explicit replacements. An exchange file carries no installation recovery guarantee. Use [operations](../OPERATIONS.md) for backups.
