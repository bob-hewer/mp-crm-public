# Record Exchange

Choose the exchange operation by the data to transfer and by the point at which the receiver needs an atomic result. The browser sends the source file to the server for parsing. Background jobs run under the initiating user's current record permissions.

| Input or output | Entry point under `/api/web` | Commit boundary |
| --- | --- | --- |
| Selected custom objects and data as JSON | [`POST /admin/configuration/export`, `/preview` and `/apply`](#portable-configuration) | One synchronous transaction for accepted definitions and record creations. |
| New rows in JSON or NDJSON | [`POST /jobs/imports`](GO_JOBS_API.md#bulk-imports-and-exports) | The worker creates a page at a time. NDJSON permits a stream larger than one JSON request. |
| New rows in CSV or XLSX | [`POST /jobs/imports/preview` and `/apply`](GO_JOBS_API.md#csv-and-xlsx-exchange) | Application publishes any requested compatible fields and enqueues the job atomically. Each later page commits independently. |
| Readable records as JSON | [`POST /jobs/exports`](GO_JOBS_API.md#bulk-imports-and-exports) | The owner retrieves completed pages through `GET /jobs/{id}/result`. |
| Readable records as CSV or XLSX | [`POST /jobs/exports/file`](GO_JOBS_API.md#export-a-selection) | The worker checks the selected versions. Download rechecks all pages before sending the file. |
| Selected ZIP sections or a whole-system export for a new installation | [`POST /admin/imports/legacy/sections`, `/preview` and `/apply`](GO_LEGACY_IMPORT.md) | The adapter submits the definitions and record graph to a single synchronous publication transaction. This archive format is accepted for import only. |

## Interactive exchange

For a worksheet import, preview the original bytes with the selected format. Map source columns to writable fields and preview the mapping. The server validates conversions and resolves authorized references. Submit the same bytes and mapping with the preview digest and a stable idempotency key. A stale digest requires a new preview. The [file contract](GO_JOBS_API.md#apply-and-track-progress) defines upload limits, progress and how to resume after a rejected page.

For a worksheet export, select explicit IDs, a one-use selection, query criteria or the complete readable object. A projected relation label is display text. A protected or inaccessible value can be blank. A spreadsheet alone cannot reconstruct a graph of identities and relationships. A download can become unavailable if current records or grants differ from the processed result.

Follow the returned `Location` for a queued command. Report the committed count if the job fails or is canceled. An earlier committed page remains in the database. Use [versioned record commands](RECORDS.md#saving-a-draft-graph) or [integration upsert](RECORDS.md#integration-intake) for updates to existing records.

The [configuration adapter](../../mp-backend/internal/core/transfer) translates compatible archive rows into the [ordinary graph writer](../../mp-backend/internal/postgres/transfer.go). Selective import can preserve source UUIDs and resolve explicit replacements. [Whole-system migration](GO_LEGACY_IMPORT.md#whole-system-migration) handles identity, historical records and settings through the metadata publisher. An exchange file carries no installation recovery guarantee. Use [operations](../OPERATIONS.md) for backups.

## Portable configuration

A signed-in human administrator with `metadata.update` can move selected installation-defined objects and active business records as JSON. Use the same session, Origin and CSRF header as other browser writes. The [browser contract](../../mp-backend/tools/webopenapi/transfer.go) exposes three POST operations and a history reader under `/api/web/admin/configuration`. POST requests use `application/json` without query parameters or an idempotency key.

Open **Administration → Data transfer**. The [object manager](GO_METADATA.md#browser-object-builder) shortcut and the empty dashboard lead to the same Import tab. CSV and XLSX commands stay in the [working list](#interactive-exchange).

* **Import** at `/crm/settings/transfer` has one file picker. The [browser](../../mp-frontend/src/workspace/BuilderTransfer.tsx) checks a short prefix before using the filename and content type as hints. A ZIP opens the [version 1 archive reader](GO_LEGACY_IMPORT.md#browser-requests). A native JSON package loads the catalog for comparison. Replacing the file clears its selection, matches and confirmation even if the new file has the same name. Neither selecting nor previewing a file writes records.
* **Export** at `/crm/settings/export` lets the administrator select definitions independently of records. For each source object, search the readable records by title and check the UUIDs. The browser downloads the JSON response directly, preserving exact numbers.
* **Operation history** at `/crm/settings/transfer-history` shows [your own transfers](#operation-history) across sessions. Search matches the displayed operation, date, state and result in loaded pages. Request earlier transfers to search more history.

For JSON, review the selected entries. The browser selects all definitions and records initially. Remove any unwanted entries and indicate which destination settings to keep. Preview shows dependencies, incompatible definitions, duplicate matches and external references. [Matching controls](../../mp-frontend/src/workspace/BuilderMatches.tsx) distinguish earlier package rows from existing records. Open an existing match in a separate tab to compare its values. Reusing the match redirects links and leaves the target unchanged. An external reference uses its original UUID unless you choose a readable replacement from the same object.

Changing the selection or retention settings clears the previous review and choices. After changing a match or a replacement, preview again. The browser submits the [same source JSON](../../mp-frontend/src/workspace/builder-transfer.ts) with the reviewed selectors and choices, preserving numeric tokens. Only a conflict-free preview at the current revision with a digest and changes can be applied. An import that includes records requires a final confirmation. After a conflict or lost response preview the package again before applying.

The [native package](../../mp-backend/internal/core/transfer/native.go) contains logical definitions, source record UUIDs and writable values. The supported scope excludes factory objects and their overrides, accounts, ACLs, field type definitions, processes, saved views, page layouts, history, file contents and file fields. The [record adapter](../../mp-backend/internal/core/transfer/native_rows.go) leaves system tags and their dictionary local to each installation. It omits tags on export and ignores incoming tag values before matching records. Generated and calculated outputs are recomputed by the destination. All field types and other platform facilities used by a definition must already exist there. New objects follow the destination's ordinary [role initialization](ACL.md#role-templates-creation-and-migration).

### Export a selection

Send the definition keys and the record IDs independently to `/export`. This example exports a customer and its order.

```json
{
  "objects": ["Client", "Purchase"],
  "records": {
    "Client": ["0ea818de-a5a2-42d2-bf75-f9ac39c8cd03"],
    "Purchase": ["ea856b09-e6f3-4842-af18-89cb9a673168"]
  }
}
```

The server reads the accepted definitions and projects the requested records under current permissions. Links travel as typed inputs on the owning endpoint. Sending the reverse collection as well could replace unrelated memberships when the importer reuses an existing customer. Select the records that own the links to transfer. Exporting one object does not recursively include other objects or linked rows.

Save the response as a JSON document. A package has `format: "mpcrm.configuration"`, `version: 1`, an `objects` map and a `records` array. The optional `catalogs` map contains the [shared choice lists](FIELD_VALUES_GO.md#contacts-and-shared-choices) referenced by exported definitions. Each UUID maps to a document with `name`, `options` and optional `key` and localized `names`. Preview and apply accept the same catalog properties. Either optional property may occur independently. An empty `names` object and omitted translations compare equally on reimport. Any translated name, option or ordering difference remains a conflict. Unknown properties invalidate the package. Multiple fields can refer to the same entry through `optionSource.catalogId`. Exporting only records leaves the lists on the source. The package version is independent of the legacy ZIP format. Each record has `object`, `id` and `values`. Keep numeric tokens exact. The export request and the extra envelope around an imported package are limited to 1 MiB each. A package can contain up to 200 definitions and 200 records in total, within 16 MiB. For larger independent data transfers use the paged jobs above.

[Factory lists](GO_METADATA.md#factory-protection) resolve by UUID against the destination. The exporter omits their definitions and all manager-only display flags. When an older package supplies inline choices, preview assigns the field its own catalog using the same generator as the object manager. Importing the original package again recognizes the generated reference if the options still match in order.

### Preview and resolve conflicts

Send the response as the `package` property of a POST to `/preview`. For example, an administrator could preview a definition and a record together with the following body.

```json
{
  "package": {
    "format": "mpcrm.configuration",
    "version": 1,
    "objects": {"Client": {"fields": {"email": {"type": "email"}}}},
    "records": [
      {"object": "Client", "id": "0ea818de-a5a2-42d2-bf75-f9ac39c8cd03",
       "values": {"name": "Example", "email": "contact@example.com"}}
    ]
  }
}
```

Omit both outer selectors for the entire package. Once either selector is present, only the explicitly selected definition keys in `objects` and source UUIDs in `records` participate. An empty list selects none of that kind. Include at least one definition or record. The [definition adapter](../../mp-backend/internal/core/transfer/native_objects.go) includes only lists needed by the selected fields. Fields retained through `keepExisting` keep their local references. The publisher checks all new lists and definitions in one candidate before accepting records.

The import screen reads enough of the original JSON to build selectors. List labels are optional. A malformed label must reach the server for the same validation as any other catalog property. Preview and apply use the same package decoder. On HTTP 400, `invalid_import` can include an `issues` array with a stable code and the relevant `object`, `field`, record `id` or `path`. Paths start at the affected definition, package or selection. For example, `invalid_catalog_names` identifies `/catalogs/<UUID>/names`. The screen translates the reason and suggests a correction. It shows the general error only if no details are available. Compiler errors are limited to public issues on submitted objects. Rejected values, internal file names and raw errors stay out of responses and transfer history.

The review reports `revision`, changed `objects`, new list UUIDs in `catalogs` when present, record count, direct object `dependencies`, outside record references in `external`, `matches` by source UUID and `conflicts`. A successful HTTP 200 can still require decisions. Only a review with a `digest` can be applied. Preview never changes the installation.

| Finding | Resolution in the next preview |
| --- | --- |
| `missing_object` | Include the referenced definition or install it first. Inspect the relation path and the object's dependency list. |
| `missing_option_catalog` | Neither the package nor the destination defines this catalog UUID. Export a definition that uses the list, include the missing entry in `package.catalogs` or correct `optionSource.catalogId`. |
| `different_definition` | Preserve existing settings by listing the object in `keepExisting`. Compatible new fields are added. A shared list with the same UUID must match the installed definition, including the key, names and option order. The import cannot overwrite it. Exclude an incompatible definition or correct it explicitly. |
| `incompatible_definition` | Different field types or relationship definitions cannot be reconciled with `keepExisting`. Align them or exclude the affected object. |
| `missing_reference` | Supply a `replacements` map from external UUID to an existing readable target UUID of the correct type, or include the missing record in the selection. |
| `duplicate` | For each source UUID, supply a matching UUID in `decisions` to reuse that record. For a suggestion alone, the value `"create"` permits a distinct record. |
| `unique_conflict` | A unique key or an occupied UUID prevents creation. Select the existing record or change the selection. |

[Duplicate search](RECORDS.md#finding-duplicates) checks selected rows against the database and one another. Both comparisons apply the graph writer's creation defaults under the importing administrator's permissions. An explicit assignment, including `null`, suppresses the default for that field. The database comparison and its transactional recheck use the published schema. Comparisons within the package use the proposed schema, so they also cover objects being created by the import.

Each match includes the record ID, version, matching fields and whether the key is unique. An empty field list identifies a UUID match. Version zero identifies an earlier row of this package. The first matching row per incoming key represents the group. Reusing an existing customer leaves its fields intact and redirects the new order to that customer. The input cannot form chains through discarded rows. The [graph writer](../../mp-backend/internal/postgres/transfer.go) rechecks links and rights, including any inverse membership changes.

For example, to use an existing customer, include `"decisions":{"0ea818de-a5a2-42d2-bf75-f9ac39c8cd03":"e7ed8245-0a40-4748-a3cf-7f6d5f17da21"}` beside `package`. If only the discarded customer referred to a sales agent, the import no longer requires that agent. Repeat preview after changing the selection or a decision. The destination assigns local identifiers to composite indexes.

### Apply the reviewed package

Send the same body to `/apply` with the returned `digest` at the outer level. The confirmation covers the actor, active revision, package, choices and observed matches. The server repeats validation and checks the stored matches and their versions inside the writing transaction. A concurrent change can require a new preview. The normal publication journal coordinates definition files with the SQL transaction. A failed insert rolls back the other rows and schema changes. The import suppresses outbound workflow triggers.

Malformed or unsupported input returns 400, an unavailable administrator grant returns 403, a stale confirmation or conflicting write returns 409 and an oversized request returns 413. After a lost reply, preview again to discover already accepted identities. A transfer is separate from [installation recovery](../OPERATIONS.md#backup-and-recovery).

### Operation history

`GET /api/web/admin/configuration/history` returns the current administrator’s receipts, newest first. The [handler](../../mp-backend/internal/api/web/transfer_history.go) and [repository](../../mp-backend/internal/postgres/transfer_history.go) require the same live administrator and metadata update permissions as the commands. The session selects the owner. The reader accepts only `limit` (1–100, default 50) and `offset` (0–1,000,000, default 0). It reads a dedicated journal, separate from background jobs and workflow runs.

Each entry identifies the operation by UUID, start time and kind. JSON uses `import` and `export`. ZIP uses `legacy` for selected sections and `restore` for the whole system. Only submitted commands enter history. File selection, section inspection and preview are outside it. The object editor sends `sourceOnly: true` with exactly one object and no record selector to read an authored definition through `/export`. This read has the same access checks and leaves no export receipt.

The server creates a `running` entry before processing the transfer. It commits successful imports with the data, including the final transaction of a full restore. A successful export means the server prepared the package. The browser may still fail to save the file. A separate bounded write records exports and failures even if the browser disconnects. A committed receipt cannot be overwritten by a later response error. Terminal entries include a finish time, the state `succeeded` and aggregate counts for definitions, catalogs, records and distinct warnings, or `failed` and a public error code. The browser translates this code into corrective guidance. Names, payloads, source IDs, validation details and credentials stay out of history.

The browser polls while a loaded entry is running. If a server interruption prevents recording an outcome, the reader reports `unknown` after three minutes, allowing for the [request deadline](API.md#timeouts-and-large-transfers). Check the destination before repeating the operation.

The [normal migration](../OPERATIONS.md#installation-diagnostics) adds `mpcrm_records.transfer_history`, its owner and time index, and the `transfer_history_store` identity marker. Earlier transfers cannot be reconstructed. Startup verification requests migration for an older installation and rejects a missing or replaced table after registration.
