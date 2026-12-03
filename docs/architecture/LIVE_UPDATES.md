# Live Updates

[Production commit notifications](../../app/server/src/mp_crm/orm/live_updates.py) use PostgreSQL LISTEN and transactional NOTIFY. Commit receipts allow the initiating client to reconcile its own successful write with an incoming change signal. Notifications carry bounded scopes and can fall back to broader invalidation when the precise payload is too large.

The [live WebSocket](../../app/server/src/mp_crm/api/live_routes.py) authenticates the browser session and verifies the origin. Connections subscribe to record topics and can share transport with field-editing observation. Projection applies the recipient's current access before emitting record, relation or presentation scope data.

Live messages signal that a projection may be stale. The client reconciles through normal queries and can resynchronize after a disconnect or overflow. Durable external events use [integration delivery](INTEGRATIONS.md).
