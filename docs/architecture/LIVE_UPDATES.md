# Live Updates

## Go browser protocol

This is the server contract for [record views](GO_PRESENTATION.md) and [collaboration](GO_COLLABORATION.md). The [React entry flow](CLIENT_RUNTIME.md#entry-and-navigation) currently has no subscription client.

Open `/api/web/live` over WebSocket on the browser origin (WSS with HTTPS). One connection follows one list, one saved card or only the account's personal updates. Use the existing session cookie. The [router](../../mp-backend/internal/api/web/live.go) checks the exact configured Origin. It rejects query strings and Authorization headers. The public integration API has no browser subscriptions. A daemon accepts at most 256 connections and eight per user, responding with HTTP 429 before upgrade when full.

### Subscribing

After HTTP 101 send one JSON text frame within five seconds. Obtain `csrfToken` from `GET /api/web/iam/session` and keep it out of URLs. Each incoming client message is limited to 4,096 bytes.

```json
{"csrfToken":"<session token>","object":"Order","id":"09aa57a3-82d0-468c-9091-95706e6c6d15","after":183}
```

Omit `id` for all readable changes on an object. Omit both `object` and `id` for the personal inbox and favorites only. Omit `after` on first connection. On reconnect use the last consumed `cursor` for the same installation, account and selection. A personal-only connection takes no cursor. Discard frames from an older socket when changing view. The first message from the server establishes a refresh point.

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

### Editing and concurrent saves

On a saved card send `{"field":"name"}` when focusing an editable field, repeat within 30 seconds while editing and send `{"field":""}` on blur. The indication expires after 45 seconds at the next refresh. Presence is advisory and local to the daemon. A readable user may appear without a field when the viewer lacks access to it. An invalid or forbidden focus can close the subscription. The server never accepts another user's identity in a focus frame.

Keep the accepted record, submitted patch and any newer local changes separate. A live event can precede its own HTTP response. Use the successful response version to reconcile it. A higher version requires a fresh read. Preserve pending local input on every refresh. On a stale browser card PATCH, HTTP 409 `record_version_conflict` may include `current`, a fresh authorized root for comparison. If absent, repeat the authorized GET. Compare against the original baseline before submitting a corrected command with the current version and a new idempotency key. A failed operation never becomes a successful edit through WebSocket.

### Delivery and recovery

The [PostgreSQL adapter](../../mp-backend/internal/postgres/live.go) checks current permissions and reads changes, policy revisions and personal state together. The router shares a PostgreSQL listener across active sockets. A committed notification wakes readers. The durable journal defines the order. The server coalesces wake-ups, bounds reads to a page and disconnects stalled writers. Subscription checks repeat on wake-up and every 15 seconds, including a passive session check that does not renew sliding sessions. A failed listener connection is retried and a successful LISTEN wakes every subscriber. Application shutdown and [manual maintenance](GO_CLI.md#maintenance-enter-and-leave) cancel and drain upgraded connections before releasing database clients. Reconnect after service resumes and refresh the selection against the new authorized snapshot.
