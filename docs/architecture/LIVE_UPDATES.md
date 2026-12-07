# Live Updates

[Production commit notifications](../../app/server/src/mp_crm/orm/live_updates.py) use PostgreSQL LISTEN and transactional NOTIFY. Commit receipts allow the initiating client to reconcile its own successful write with an incoming change signal. Notifications carry bounded scopes and can fall back to broader invalidation when the precise payload is too large.

The [live WebSocket](../../app/server/src/mp_crm/api/live_routes.py) authenticates the browser session and verifies the origin. Connections subscribe to record topics and can share transport with field-editing observation. Projection applies the recipient's current access before emitting record, relation or presentation scope data.

Live messages signal that a projection may be stale. The client reconciles through normal queries and can resynchronize after a disconnect or overflow. Durable external events use [integration delivery](INTEGRATIONS.md).

## Browser transport

[The browser transport](../../app/client/src/core/runtime/live-transport.ts) uses VueUse `useWebSocket` for creating the socket and retrying an unexpected disconnect after five seconds. A browser `online` event opens a closed connection immediately and cancels any pending retry. The application runtime owns the transport lifetime and explicitly stops it on logout or session expiry. Close code `1008` expires the current session. Explicit stop cancels retry and preserves the browser's empty Close frame. Transport callbacks accept messages only from the current open socket and disconnects only from the current active transport.

[`LiveUpdates`](../../app/client/src/core/runtime/live-updates.ts) owns session admission, readiness after the application `connected` frame, subscription coverage, sequence recovery, commit receipts, cache invalidation and draft revalidation. Field editing shares the current socket. Commands are sent on an open connection without a queue across reconnect. Reconnect restores observation and reconciles state through the existing application protocol.

[Table row coloring](TABLES.md#global-row-coloring) uses request IDs on the same socket. Color responses are handled independently of the notification sequence. Disconnecting or stopping the transport completes outstanding color requests without decorations. Reconnect reconciles the view through the existing refresh flow.
