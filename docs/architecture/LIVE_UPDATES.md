# Live Updates

## Go browser protocol

This is the server contract for [record views](GO_PRESENTATION.md) and [collaboration](GO_COLLABORATION.md). Use a [live page](#live-pages) to display current values or omit `query` to follow change notifications. See [live records in React](CLIENT_RUNTIME.md#live-records-in-react) for the subscription, display and editing lifecycle.

Open `/api/web/live` over WebSocket on the browser origin (WSS with HTTPS). The browser shares a connection per tab and session across personal updates, journals, saved cards and table windows. Use the existing session cookie. The [router](../../mp-backend/internal/api/web/live.go) checks the exact configured Origin. It rejects query strings and Authorization headers. The public integration API has no browser subscriptions. The router tracks each physical connection through shutdown. There is no fixed per-user or daemon-wide count of open tabs.

### Subscribing

After HTTP 101 send the first subscription as a JSON text frame within five seconds. Use the `csrfToken` from the [authenticated entry state or session response](AUTHENTICATION.md#browser-sign-in) and keep it out of URLs. A client message carrying a query can use up to 128 KiB to accommodate the continuation and the projection. Other client messages are limited to 4,096 bytes.

The [transport](../../mp-backend/internal/api/web/live_stream.go) uses a positive, strictly increasing safe integer `stream` for each new subscription on the connection. Send `csrfToken` on each subscription. Add the matching `stream` to every subsequent message in either direction. Cursors, query sequences, projections, presence and terminal frames belong to the indicated subscription. Discard late frames for a retired stream. Closing a stream cancels its pending read and leaves the others running.

```json
{"stream":1,"csrfToken":"<session token>"}
{"stream":2,"csrfToken":"<session token>","object":"Order","query":{"fields":["name"]}}
{"stream":2,"query":{"fields":["name","buyer"]}}
{"stream":2,"unsubscribe":true}
```

Each line is a separate frame. Up to 32 projections or journal subscriptions can be active on one connection, including those finishing cancellation. An additional subscription receives `unavailable` and may retry. The server limits the presence sample to 256 other participants. The examples below omit the stream identifier. Older clients can omit it on all frames for a single subscription. Mixing protocols, reusing IDs or sending invalid credentials closes the connection.

### Live pages

Request the visible window and the columns needed to render it. For a table, send a [record query](QUERY_API_GO.md) with an explicit array of logical `fields`. A card adds the saved `id` and uses only projection options. Neither request uses `after`. The first `ready` includes the current selection and replaces the separate initial query for these values. The session, current permissions, journal head and data are checked before sending the page.

```json
{
  "csrfToken":"<session token>",
  "object":"Order",
  "query":{
    "fields":["name","buyer","balance"],
    "relatedFields":["buyer.phone"],
    "sort":[{"field":"name"}],
    "limit":40,
    "includeTotal":true
  }
}
```

```json
{
  "csrfToken":"<session token>",
  "object":"Order",
  "id":"09aa57a3-82d0-468c-9091-95706e6c6d15",
  "query":{"fields":["name","balance"],"includeAvatar":false}
}
```

For the card above, the first message can look like this.

```json
{
  "type":"ready","cursor":184,"selection":1,"presence":[],"comments":true,"personal":true,
  "page":{
    "order":["09aa57a3-82d0-468c-9091-95706e6c6d15"],
    "items":[{"id":"09aa57a3-82d0-468c-9091-95706e6c6d15","version":8,"values":{"name":"Order 42","balance":"7000"}}],
    "nextCursor":""
  }
}
```

* The table supports `filter` or `filterText`, `sort`, `search`, `includeTotal`, `limit` and a position. The [200-row and 4 MiB limits](QUERY_API_GO.md) apply before comparing pages. Requests for candidates, draft sources and count-only queries stay on HTTP. Cards use the one identified row. Image options and [related fields](QUERY_API_GO.md#related-display-fields) work on both. An empty `fields` array requests no direct values.
* Use `cursor` for sequential scrolling. For a jump, the table can instead use `offset`, a zero-based integer from 0 to 2147483647 in the authorized, filtered and sorted result. Repeat the offset when keeping that window. Deep offsets can cost more to scan. A request can use only one position mechanism. A short page with a continuation still has more rows.
* A virtualized client can request a small margin around the visible rows. Keep the current window rendered while preparing its replacement. Share identical reads within the same account, permissions, schema and selection. Avoid an HTTP fetch for rows already supplied by this socket. If prefetching adjacent windows, bound the buffer, cancel superseded reads and refresh a returning window before relying on its contents.
* A requested field can have [dynamic rules](FIELD_VALUES_GO.md#dynamic-rules). The server returns the available `ruleStates` for requested fields and keeps auxiliary values private. Keep conditionally visible fields in the request if the rule must stay current. When a column was left out entirely, request it again on reveal. A page is a query projection. It does not replace the [editor warning check](RECORDS.md#errors-and-warnings) on a detail read or save.

#### Switching windows and applying changes

Send a complete replacement `query` on the same subscription when changing columns, sort, filter or window. This keeps the object and optional card ID fixed. Reuse the current cursor or the latest `nextCursor` on that socket when changing projection only. A change to criteria or order requires a fresh position. HTTP cursors keep their ordinary query binding.

```json
{"query":{"fields":["name","balance","status"],"includeAvatar":false}}
```

```json
{
  "type":"update","cursor":184,"selection":2,"presence":[],
  "page":{
    "items":[],
    "extend":[{"id":"09aa57a3-82d0-468c-9091-95706e6c6d15","version":8,"values":{"status":"open"}}],
    "nextCursor":""
  }
}
```

The initial `selection` is 1. Count each subsequent query sent on this subscription. The server can combine rapid changes and acknowledge the last selection directly. Even an identical selection receives a page acknowledgement. Apply every received page in socket order to the confirmed snapshot. Render only the latest requested window.

The numeric frame `cursor` tracks the [commit journal](GO_HISTORY.md#live-cursors). It can repeat on a projection change or a clock tick. A linked value may change while the version of its source stays the same. Apply these updates even when both numbers are unchanged. Only a string continuation from `page.nextCursor` belongs in `query.cursor`.

On the first page of an object list, `query.watchContinuation: true` asks the server to notify the browser when a recheck could affect later pages. It requires no cursor and an absent or zero offset. If the first page still has a continuation but its contents and metadata are unchanged, the update carries an empty `page.items` and the current `page.nextCursor`. This tells [CRM List](RECORD_VIEWS.md#connected-workspace) to refresh any loaded [continuations](QUERY_API_GO.md) through the browser query endpoint. The socket exposes no extra row IDs or values.

| Member | Client action |
| --- | --- |
| `page.items` | Always present, possibly empty. Replace each returned row by ID. Remove old keys absent from the replacement. Apply link identity, title, navigation rights, image and related values together. |
| `page.extend` | Add new keys in `values` and `relatedValues` to the matching ID and version. Keep explicit nulls. A missing row, mismatched version or existing key requires a fresh subscription. |
| `page.order` | Always present on the initial page. Replace membership and order after applying the rows. Evict missing IDs. An empty array clears the window. Omission on a later page preserves the prior order. |
| `page.nextCursor` | Always present. Replace the continuation on every page. An empty string ends the selection. |
| `page.total` | Replace the count, including zero. If a page omits it, clear the previous count. |
| `relations` | On a saved card, refresh the linked rows, order, count and totals for each listed field. Apply any accompanying page first. |
| No `page` | Preserve the selection on relation, presence, personal or discussion updates. Handle connection and permission failures separately. |

The [page reader](../../mp-backend/internal/postgres/live_page.go) checks the committed journal against the objects read by the plan. A direct card can skip changes to unrelated rows. Links include the sources of display names. If a private dependency cannot be narrowed down safely, a commit triggers a fresh authorized query. Time-dependent filters and rules also refresh on the 15-second check. The server re-evaluates the bounded selection so that a row entering or leaving a filter can change the order, count and continuation together.

For offset windows with an exact total, a socket can reuse the count and up to three seek positions from the previous page. The server validates the new projection and binds reuse to the object, principal and memberships, policy and schema revisions, compiled selection and arguments, order and journal head. Changing visible columns alone keeps the selection valid. A forward window can seek to the nearest earlier position and skip the remaining rows. A jump without an anchor uses the full offset. The server retains only accepted positions and drops oversized sort keys. A fresh query recalculates the total after invalidation. Time-sensitive queries, rules with external inputs and the User list bypass reuse. Account creation can change that list outside the record journal.

The [socket comparison](../../mp-backend/internal/api/web/live_page.go) retains row fingerprints, IDs, bounded column names and pagination metadata between reads. It compares the complete projected JSON. When adding columns it can send `extend` if removing the added keys reproduces the previous fingerprint. Access changes, removals or uncertainty use full replacement rows. Several committed changes can become one display update. Use [history](GO_HISTORY.md) to inspect individual edits.

#### Linked tables on a saved card

Changing the price of a linked item can affect a [table and its totals](GO_PRESENTATION.md#totals-for-a-relation-table) while the card version and all link labels remain unchanged. The card socket can send this update without a page delta.

```json
{"type":"update","cursor":185,"selection":1,"presence":[],"relations":["items"]}
```

The [page reader](../../mp-backend/internal/postgres/live_page.go) checks the current authorized card against journal entries since the last snapshot on this subscription. It checks all projected plural relations in one query when the journal has advanced and there are navigable links. Each affected logical field appears once. Label-only links, hidden identities and unrelated records cannot trigger a hint. The check covers members outside the current table filter or window because an edit may bring them into the result. Changing the card projection keeps the journal boundary for concurrent edits.

This shares one socket across the card's tables. The hint carries no target IDs or values and covers direct member edits only. Changes to a nested projection or a time-dependent calculation may need a separate refresh. Use the current card snapshot for changes in membership and navigation rights. On a new connection reread the linked tables against the fresh snapshot.

#### HTTP snapshot

If a WebSocket upgrade fails, a subscription is unavailable or the first response stalls, request `POST /api/web/live/snapshot` with the session cookie, the usual Origin and CSRF headers and a body containing `object`, optional `id` and `query`. The [snapshot handler](../../mp-backend/internal/api/web/live_snapshot.go) uses the same authorized selection as the first subscription read. It returns a single `ready` frame with selection 1 and the whole page, or a terminal `revoked`, `resync` or `unavailable` frame. It accepts no journal cursor, focus or stream ID. HTTP snapshots have no peer presence. Subsequent edits use the normal versioned write API.

#### Reconnecting

On reconnect, start with a fresh query and replace the old baseline. A new connection cannot reuse the previous socket's knowledge of earlier column selections. Use a continuation issued for the exact query, repeat the table offset or start at the first page. A projected `resync` ends the subscription. Refresh permissions and schema and check the selection, cursor and size before subscribing again. Avoid retrying a rejected projection unchanged. On `revoked`, remove inaccessible data immediately. Discard frames from retired sockets. Keep pending input separate from the server snapshot.

### Change notifications

Without `query`, the subscription follows the journal. For example, a reconnect for a saved card can send the following frame.

```json
{"csrfToken":"<session token>","object":"Order","id":"09aa57a3-82d0-468c-9091-95706e6c6d15","after":183}
```

Omit `id` for all readable changes on an object. Omit both `object` and `id` for the personal inbox, favorites and [workspace updates](#workspace-updates). Omit `after` on first connection. On reconnect use the last consumed `cursor` for the same installation, account and selection. A personal subscription takes no cursor. Discard frames from an older socket when changing view. The first message from the server establishes a refresh point.

```json
{
  "type":"ready",
  "cursor":184,
  "changes":[{"eventId":184,"object":"Order","id":"09aa57a3-82d0-468c-9091-95706e6c6d15","version":8,"action":"update"}],
  "presence":[{"userId":"f757bfb8-b65c-4235-8b86-42ed3eb28374","field":"name"}],
  "comments":true,
  "personal":true
}
```

| `type` | Client action |
| --- | --- |
| `ready` | Refresh the current authorized snapshot after subscribing. Queue intervening invalidations until that read completes. Optional replay helps reconcile pending saves. |
| `update` | Apply invalidations. Replace presence with the entire array, including an empty array. A personal or presence change can arrive without a record change. |
| `resync` | Discard stale server projections, reload permissions and schema and repeat the active reads. Keep pending local edits separate. Covers policy or catalog changes, a future cursor and more than 100 pending visible events. |
| `revoked` | Stop using this subscription. Remove the inaccessible server data, check the session and refresh navigation. A trashed, removed or newly inaccessible card can all cause this. |
| `unavailable` or disconnect | Retry with backoff and refresh on reconnect. Stop retrying when the user logs out. |

The cursor advances past changes outside the subscription. Gaps between event numbers are normal. Only record identity, action and version travel in `changes`. Refresh affected lists including counts and aggregates through their normal queries. A previously unseen record can enter a filter. A known record may leave it. For a card, use the detail GET and recheck any dependent draft projections. Refresh the [discussion](GO_COLLABORATION.md) when `comments` is true and the inbox and favorites when `personal` is true. These hints can be coalesced. Read [history](GO_HISTORY.md) for individual changes.

### Workspace updates

A personal subscription sends only `{"csrfToken":"<session token>"}`. The server compares shared settings and this account's own revisions in the same read as its collaboration cursors. An `update` can include `"settings":["workspace","views"]`. Other possible entries are `theme`, `layout`, `tags`, `profile`, `tasks` and `taskLists`. Each entry names a collection to reread through its authorized HTTP endpoint. The hint contains no changed values, object keys or owner IDs. A catalog publication or membership revision change produces `resync`, including on a personal connection with no open record. That connection can continue receiving updates.

For task readers, the server also compares the latest journal event for Task (`tasks`) and for the list directory, including TaskFolder, TaskBoard, TaskStage and TaskType (`taskLists`). These object-wide checks cover tasks entering or leaving a selection. Neither the journal positions nor any record identifiers reach the personal socket. An ordinary CRM link change advances the shared `live.tasks` revision. Read receipts advance the assignee's own revision in the same section. Both trigger `tasks` even when the task version stays the same. The record subscription still carries the discussion signal for an open card.

A committed change wakes the listener. Theme, workspace, tags and profile already have durable revisions. Saves, deletes and imports of shared layouts, saved views and view preferences advance version-only sections `live.layout` and `live.views` in the preference store in the same transaction. A private view advances its owner's counter, including when another user shares a copy with that owner. These sections are internal and unavailable through the preferences API. Reconnecting the shared listener wakes all subscriptions to compare their durable revisions. After reconnecting, refresh even if `ready` has no settings hints.

### Editing and concurrent saves

On a saved card send `{"field":"name"}` when focusing an editable field, repeat within 30 seconds while editing and send `{"field":""}` on blur. An expiry timer clears the indication after 45 seconds without renewal. Presence is advisory and local to the daemon. A readable user may appear without a field when the viewer lacks access to it. An invalid or forbidden focus can close the subscription. The server never accepts another user's identity in a focus frame.

Keep the accepted record, submitted patch and any newer local changes separate. Submit only changed writable attributes. Coalesce blur and explicit save of the same edit. Reuse the [same command key](RECORDS.md#retrying-a-mutation) when retrying a lost response. Use one [membership delta](RECORDS.md#atomic-membership-edits) for a set of additions and removals, preserving participants outside the loaded view.

Keep the pending value visible until its acknowledgement or an explicit failure. Where a published calculation can be evaluated locally, show its result while waiting. A live event can precede its own HTTP response. Reconcile accepted versions without overwriting newer input or replacing a fresh live projection with stale related data from an acknowledgement. Merge a partial relation response only into its own field. Keep newly selected labels and images together with their target. A matching confirmation needs no redraw or duplicate read. A notification without an adequate projection requires an authorized refresh.

On a stale browser card PATCH, HTTP 409 `record_version_conflict` may include `current`, a fresh authorized root for comparison. If absent, repeat the authorized GET with the editor’s cancellation signal. Stop on denied access, disappearance, a non-advancing revision or a missing member of an edited field. The task header compares priority and schedule against the original values, keeping schedule attributes together. In a saved task card, an incoming deadline or reminder update preserves an open reminder edit. Submit only the edited attributes against their original baseline. A change of record, field mapping or permissions retires that editor. A task type form resolves its independent properties separately before a single PATCH. Compare against the original baseline before submitting a corrected command with the current version and a new idempotency key. A failed operation never becomes a successful edit through WebSocket.

### Delivery and recovery

The [PostgreSQL adapter](../../mp-backend/internal/postgres/live.go) checks current permissions and reads changes, policy revisions and personal state together. The router shares a PostgreSQL listener across active sockets. The [listener](GO_HISTORY.md#live-cursors) can narrow a record signal to one object. The router wakes subscriptions for that object, projections that depend on it and readers whose dependencies are unknown or being replaced. A task subscription also follows TaskList changes even when it only consumes history, since list membership affects task visibility. Global signals reach every subscriber. The durable journal defines the order. The server coalesces wake-ups, bounds reads to a page and disconnects stalled writers. Each wake-up checks the session without extending it and reads the current projection with fresh permissions. A [session watcher](../../mp-backend/internal/iam/session_live.go) per connection reacts to revocation, renewal, expiry or loss of trust in the session monitor. The WebSocket ping every 15 seconds does not read application data. Only clock-dependent queries retain a 15-second refresh. A silent shared database listener gets one connection probe after 15 seconds of inactivity. A lost signal can delay a field update until a later relevant event, a new selection or reconnection. A failed listener connection is retried and a successful LISTEN wakes every subscriber. Application shutdown and [manual maintenance](GO_CLI.md#maintenance-enter-and-leave) cancel and drain upgraded connections before releasing database clients. Reconnect after service resumes and refresh the selection against the new authorized snapshot.
