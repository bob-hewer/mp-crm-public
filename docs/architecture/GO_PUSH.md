# Browser notifications with Web Push in Go

A push wakes a service worker to refresh the authenticated inbox. The [sender](../../mp-backend/internal/app/push.go) encrypts an empty message. No account, object, comment, field, category, count or notification identifier travels in its body. A browser without an active session must authenticate before reading details. Receiving a push never marks an item as read.

## Browser API

All paths below start with `/api/web/notifications/push`. The [router](../../mp-backend/internal/api/web/push.go) requires a session and applies the usual origin and CSRF checks to all non-GET requests. Keep endpoint URLs and keys out of logs, query strings and diagnostic reports. Send JSON bodies of at most 16 KiB.

| Request | JSON input | Success |
| --- | --- | --- |
| `GET /config` | None | `200` with `publicKey`, the base64url VAPID public key |
| `PUT /subscription` | Browser `PushSubscription.toJSON()` with `endpoint`, `keys.auth`, `keys.p256dh` and optional `expirationTime` | `204` |
| `POST /subscription/status` | `endpoint` | `200` with `enabled` for the current account |
| `DELETE /subscription` | `endpoint` | `204` even if absent or owned by another account |

Use the public key for the browser's application server key. The subscription needs a 16-byte authentication secret and an uncompressed P-256 public key, both base64url encoded. An omitted or null expiration means the browser provided no deadline. Otherwise supply a future Unix timestamp in milliseconds. Malformed input returns `400 invalid_push`.

An endpoint has one recipient at a time. A browser may switch accounts by supplying the same endpoint and both matching keys. Changing a registration replaces its internal UUID so a delayed rejection or expiration cannot remove its replacement. An identical PUT preserves the UUID. Attempting to take over another account's endpoint with different keys or exceeding 16 active subscriptions per account returns `409 push_conflict`. This limit bounds the number of delivery jobs per inbox entry. A registration belongs to the account beyond the session that created it. Use DELETE when disabling notifications for a browser.

## Browser preferences and connection

[Notification settings](../../mp-frontend/src/workspace/NotificationSettings.tsx) use the signed-in user's workspace preferences. Read them in `GET /api/web/workspace` and write the personal layer through `PUT /api/web/workspace/preferences` against the loaded personal and workspace revisions. The `notifications` key is one value. A personal value takes precedence over the shared one.

| Setting | Type and default | Effect |
| --- | --- | --- |
| `notifications.badge` | Boolean, true | Show the server unread count on the installed application icon when the browser supports badges. This does not change the unread count in the CRM. |
| `notifications.categories.<category>.popup` | Boolean, true | Show new unread entries of this category as brief in-app notifications while the workspace is visible. |
| `notifications.categories.<category>.push` | Boolean, true | Allow wake-ups for this category on registered devices. An account with no registered devices receives no pushes. Existing devices retain delivery until explicitly muted. |

The category names are `mention` (mentions), `reply` (replies), `favorite` (favorite updates), `task_assignment` (task assignments), `task_reminder` (reminders) and `task_digest` (task summaries). They match the [inbox filters](GO_COLLABORATION.md). Turning off a channel leaves the entry in the inbox and preserves its read status.

Opening settings checks the status of an existing browser subscription. Only an explicit connection requests permission and registers the [service worker](../../mp-frontend/public/notification-sw.js). This requires a secure context with service workers, notifications and Web Push support. Disconnecting checks ownership, removes the server registration and unsubscribes the browser. Account settings and device registration are independent. Changing a category or resetting a preference cannot subscribe a browser.

A wake-up shows a generic MP CRM notification, tells open workspace tabs to refresh their authenticated inbox and refreshes the installed application badge where supported. The worker clears the badge on an expired session or when disabled. Selecting a system notification focuses an open workspace or opens `/crm`. No record identifier is stored in the notification. Missed wake-ups are recovered by ordinary inbox reads.

## Delivery and recovery

The [PostgreSQL adapter](../../mp-backend/internal/postgres/push.go) creates the installation VAPID pair once in the private record schema. Catalog publication checks both table identities and the key pair. A partial restore that loses a table or key stops publication. The database and its backups contain sensitive endpoints, authentication secrets and the signing key. Keep them private and restore them together with the inbox and queue.

Creating an inbox entry [enqueues one job per active device for enabled categories](../../mp-backend/internal/postgres/push_jobs.go) in the same PostgreSQL transaction. Job input contains only the subscription and notification IDs, with the recipient as owner. No network request runs inside a transaction. The [worker](../../mp-backend/internal/core/push/worker.go) rechecks current inbox eligibility, including record and feed access, the current category preference, unread state and dismissal, then the live lease, matching recipient, subscription UUID and expiry before every attempt. A later change may race a request already in flight. The empty payload and authenticated refresh limit what that request can reveal.

The destination must be an HTTPS browser push endpoint of at most 2,048 printable ASCII bytes on FCM, Mozilla, Apple or Windows push services. The [allowlist](../../mp-backend/internal/core/push/subscription.go) applies at registration and delivery. Connections go directly to port 443, reject private, shared and non-global-unicast addresses at dial time, and never follow redirects. The VAPID contact uses the trusted HTTPS application origin, with `mailto:postmaster@localhost` as a fallback. The request timeout is eight seconds. Providers receive a ten-minute TTL and an `inbox` topic so pending wake-ups may coalesce.

Both jobs use the [webhooks queue group](GO_JOBS.md#execution-and-recovery). Pausing or scheduling that group affects wake-ups and physical cleanup. Neither kind is available for user-created schedules.

- A 2xx response counts one accepted wake-up. A crash before acknowledgment can cause a repeat. Acceptance does not guarantee display.
- Transport failures, 408, 429 and server errors use the ordinary bounded retry policy. Other rejections end the run.
- A 404 or 410 removes the exact subscription that received the rejection. A known deadline also schedules a durable cleanup job. Expired subscriptions immediately cease to qualify even if cleanup is delayed. Removal and job completion commit together under the lease. A stale job skips a removed or replaced registration.
- Failed, missed or coalesced wake-ups leave the durable inbox available for the next authorized refresh.
