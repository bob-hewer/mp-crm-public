# Go record history and live changes

[Record commands](RECORDS.md#go-record-api) produce one committed change per affected identity per transaction. The browser history route returns authorized differences for a single record. The [live adapter](LIVE_UPDATES.md) uses the committed journal to deliver change notifications or refresh an authorized selection.

## Commit boundary

The PostgreSQL record transaction owns a [pending journal](../../mp-backend/internal/postgres/history_write.go). The graph captures addressed columns and relation endpoints before releasing any keys. Both ends of a paired link use the same physical membership as record reads. An incremental link edit reuses its complete graph baseline and the final membership read for the response, before row-level filtering. A subsequent edit within the transaction invalidates the final membership. The journal batches any remaining reads at commit. A changed materialized calculation contributes its old value from the calculation statement, including updates to other records. A successful set-based import registers all created rows. Its fallback discards the tentative state when rolling back the import savepoint. Lifecycle and merge operations include changed peers, cascades and redirects of inactive links.

An integration upsert isolates its pending changes inside a savepoint. Releasing it passes the journal to the outer transaction. Rolling it back discards attempted writes while preserving any earlier changes. A conflict receipt alone produces no record event.

The first value survives subsequent edits in the same transaction. The final read follows all saves, calculations and rule checks. The journal drops unchanged values and uses the committed row version. Each change includes the initiating User, including API users and the system identity for automatic expiry. The version can advance even when there is no visible value difference. A trigger on a physical table would also observe temporary key releases and miss changes to inverse projections. New write paths must register their original values and changed identities before modifying them.

Before acquiring the [journal lock](#live-cursors), the [writer](../../mp-backend/internal/postgres/history_write.go) reads favorite recipients, active [workflow triggers](GO_WORKFLOWS.md#triggers-and-human-work) and interest in [outgoing webhooks](GO_WEBHOOKS.md#receive-events) in one PostgreSQL batch. These reads share the edit's transaction snapshot. Only after the entire batch succeeds does the writer enqueue notifications and prepare [automatic runs](../../mp-backend/internal/postgres/workflow_triggers.go) and their first jobs. Each changed record has one journal entry. The writer processes the same sorted records and process keys in order, starting an event before any date occurrence for that definition. Date triggers share one authorized read of the final row.

The locked append returns event IDs. In that statement PostgreSQL binds each new automatic run to its record's event, completing its cause with the event ID and initiating process ID. The writer checks the number of updated runs against the prepared IDs. A missing binding aborts the transaction. Matching webhook jobs use the same returned events in event and subscription order. This leaves an extra update for each automatic run, while other writers can proceed during trigger evaluation, scheduling and job preparation.

No run or ticket is visible until commit. A cancellation during any of these steps is a definite rollback, even if a command receipt was already written. A [draft save](RECORDS.md#editing-a-server-side-draft) releases the revision for editing in that case. A failed operation, preview or discarded serialization attempt publishes nothing. A successful command replay reads its receipt without appending another event. Metadata publication and its initial materialization of new columns follow the catalog revision. Purely virtual results have no stored value history.

The batch append looks up each changed record's final version by primary key within a single SQL statement. A join to the entire lifecycle table can cause PostgreSQL to scan all versions for a single edit. Under serializable isolation that can create read dependencies between writers editing unrelated records. A purge uses the version captured before removing the lifecycle row.

Permanent purge removes that record's history and appends a value-free purge marker. This also applies to the source of a merge. A new draft with the same UUID has a new history. Earlier references from other records are suppressed using the target's latest purge marker. While a record exists, history has no automatic age limit. Backups therefore contain historical values even for fields now hidden. Large changed collections or text values increase the size of the transaction and the retained journal.

## Browser history

`GET /api/web/records/{object}/{id}/history` requires a human session and current `read` and `read_feed` grants for that row. The same row scopes apply in the trash. The [reader](../../mp-backend/internal/postgres/history_read.go) evaluates current metadata, field and attribute grants under both actions. It checks access to the author and linked targets again in that snapshot. Unavailable identities and historical display labels are omitted. An incompatible scalar after a field retype is omitted as well.

The response contains `items` in descending `eventId` order and an optional `nextBefore`. Each item includes `object`, `id`, `version`, `eventId`, `action`, UTC `at`, and the `before` and `after` maps. The optional `actorId` requires access to the corresponding author identity. Maps use record attribute keys, group multiple values by item and retain only visible differences. An explicit clear can produce a null or empty list. A create has an empty `before`. Archive and delete both enter the trash and use `delete`. Lifecycle transitions can have empty maps. An update with no visible difference is omitted.

| Query parameter | Meaning |
| --- | --- |
| `limit` | 1 through 100 visible entries, default 50. The 4 MiB item budget may end a page earlier. An oversized first item fails the request. |
| `before` | Exclusive positive event ID from the previous page's `nextBefore`. Omit for the newest changes. |
| `field` | Match a visible changed field or scalar attribute. |
| `actorId` | Match a visible author UUID. |
| `action` | Select `create`, `update`, `delete` or `restore`. A purge marker cannot be read as a record. |

Filters combine by intersection. Pagination and field matching run on the projected differences. A hidden-only edit cannot produce a match or a continuation cursor. The reader scans bounded chunks to find the next visible item, so restrictive grants can require additional reads.

## Administrative audit

The [audit screen](../../mp-frontend/src/workspace/Audit.tsx) at `/crm/audit` queries `GET /api/web/admin/audit`. Human administrators and users with [delegated `admin/audit` read access](ACL.md#file-and-administration-permissions) can browse changes across objects or narrow the list by object key (`object`), record UUID (`recordId`), visible author UUID (`actorId`) and lifecycle action (`action`). Each filter is optional. They combine by intersection. The response, `limit`, `before` and available actions follow [browser history](#browser-history). Field filters belong to an individual record's history because field definitions vary across objects.

The [audit reader](../../mp-backend/internal/postgres/history_audit.go) checks the human account and its current audit permission inside the journal read transaction. It groups each chunk by object and current row scopes, then applies the same `read` and `read_feed` projection as the card, including linked identities and historical values. The reader skips updates with no visible changes and builds the cursor from visible events only. A purged record cannot be reconstructed through this route. The screen shows committed record changes, so it excludes login activity, settings operations and failed requests.

## Live cursors

[PostgreSQL](../../mp-backend/internal/postgres/history_events.go) keeps a durable event ID in the browser-safe integer range. Sequence allocation alone can leave a late commit behind a cursor already sent to a client. Writers acquire a transaction-scoped advisory lock immediately before the final append and use an identity sequence with a cache of one. This serializes the append and commit across writers, including independent objects. Regular graph planning, field validation and collection reads run before the lock. Aborts can leave gaps. Readers compare IDs by order and never assume consecutive numbers.

The same transaction issues `NOTIFY mpcrm_record_changes` with an empty payload. The listener uses an independent connection, subscribes to record and collaboration changes and wakes its consumer immediately after subscribing. The consumer can then read everything committed up to its snapshot, including changes made during a disconnection. Wake-ups can be coalesced. The database supplies the cursor and events.

After a record signal, the shared listener checks the latest journal entries, ACL revision and catalog digest in one snapshot. Up to 256 new entries for one object can identify that source for [subscription routing](LIVE_UPDATES.md). The listener requests a global refresh on reconnect, on a permissions or catalog revision change, on User, Role or Group edits, on mixed or larger batches, and when no source can be determined. Collaboration notifications also use the global path. These hints stay inside the server. Each subscription continues to read through its own authorized snapshot.

The [notification reader](LIVE_UPDATES.md#change-notifications) verifies `read` on every request and returns changes in ascending order. It may advance the cursor over other objects or inaccessible records. A full page stops at its last returned event. A cursor beyond the current head requires resynchronization, as does a gap too large for the live adapter to replay. Permanent removal or loss of access invalidates a single-card subscription. The event envelope contains no field names or values and grants no right to save over a newer version.

[Live pages](LIVE_UPDATES.md#live-pages) use the journal head as a refresh point. The ordinary authorized query reads the latest values from the same database snapshot. A change to a related object can affect the projection without an event on its root. The journal's private before and after images stay on the server.
