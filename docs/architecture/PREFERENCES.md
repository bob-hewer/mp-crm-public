# Preferences

## Browser theme in Go

The browser reads two independent layers of the `theme` settings section. The instance supplies the defaults for all accounts. Each person can store overrides on their own account. The same document can contain the light and dark modes. The browser chooses the active mode and applies a personal value in preference to the instance value for the same key. If neither layer has a key, use the built-in frontend default.

Every operation uses [browser authentication](../ARCHITECTURE.md#browser-access-and-frontend-development) and returns the same state on success. Use a session cookie and send `X-CSRF-Token` and the trusted origin for writes. These routes have no public v1 equivalent. GET and PUT responses use `Cache-Control: no-store`.

| Method and path | Who | Request |
| --- | --- | --- |
| `GET /api/web/theme` | Signed-in human | No body. Read the instance defaults, caller's overrides and current `canManage`. |
| `PUT /api/web/admin/theme` | Human administrator | Replace all instance values using the observed `theme.revision`. |
| `PUT /api/web/theme/preferences` | Signed-in human | Replace only the caller's overrides using both observed revisions. |

The initial `200` response has the following shape. `canManage` is true for administrators. It controls the instance editor. Personal edits require no per-key grants.

```json
{
  "theme": {"formatVersion": 1, "revision": 0, "values": {}},
  "personal": {"revision": 0, "values": {}},
  "canManage": false
}
```

An administrator can send this body to `PUT /api/web/admin/theme`.

```json
{
  "formatVersion": 1,
  "revision": 0,
  "values": {
    "mode": "system",
    "typography.body.weight": 400,
    "light.colors.surface": {"palette": "slate", "shade": "50"},
    "dark.buttons.solid.tone": {"palette": "blue", "shade": "400"},
    "dark.buttons.solid.hover.fill": {"color": "current", "alpha": 90}
  }
}
```

The first successful write advances `theme.revision` to 1. A user reading that version can send the following body to `PUT /api/web/theme/preferences`.

```json
{
  "themeRevision": 1,
  "revision": 0,
  "values": {"mode": "dark", "typography.body.weight": 500}
}
```

The result contains the common values and `personal.revision` 1. Use the returned documents as the next editing baseline. Serialize saves for each layer. To reset this user's overrides, send `{"themeRevision":1,"revision":1,"values":{}}`. To clear a single override, omit that key while sending the other personal entries. Do not copy the resolved theme into the personal document. That would freeze inherited defaults at their current values.

### Format and conflicts

* `values` is a flat object of up to 4,096 atomic keys. A key contains 1–160 ASCII characters in nonempty dot-separated segments made of letters, digits, underscores and hyphens. Dots do not imply traversal. An object or array value replaces the entire value at its key. JSON null is a value. Removing a key restores inheritance.
* The server validates the envelope and preserves opaque JSON values. The renderer owns the supported keys, data types, palettes, ranges and fallbacks. Treat values as data. Apply only recognized settings and retain unknown entries when editing a supported format.
* The frontend owns `formatVersion`. Use an integer from 1 through 9,007,199,254,740,991. Changes to ordinary values within a format keep personal overrides. A different format hides incompatible overrides and exposes an empty personal document at revision zero. Reverting the format before that person writes again restores their previous overrides. The first personal replacement for the new format supersedes the older document. A client that cannot interpret the format should leave the stored values untouched.
* `revision` is a server-managed counter for each section and layer. A successful replacement increments it even for a reset. A personal save also checks `themeRevision` so an editor based on previous defaults cannot overwrite newer choices. On `409 theme_conflict` reload the current state, reconcile local edits and submit with the new revisions. Preserve unsaved input on a network failure and refresh before retrying.
* Send `application/json` without query parameters or an idempotency key. A write accepts at most 1 MiB and 32 nested containers including the envelope. Duplicate properties, unknown envelope members, invalid keys and absent required values return `400 invalid_theme`. The server returns `413 request_too_large` for oversized bodies and `415 unsupported_media_type` for unsupported media types. The caller cannot select an owner.
* Errors use `{"error":"code"}`. A missing session returns `401 unauthorized`. An unauthorized instance save returns `403 theme_forbidden`. Origin and CSRF failures use the standard browser errors. A storage failure can return `503 theme_unavailable`.

### Persistence and server cache

The [account repository](../../mp-backend/internal/postgres/preferences.go) stores one PostgreSQL document per section and owner. A null owner denotes the instance. The unique constraint covers null owners too. Deleting an account removes its personal documents. The registration seal records the store identity so publication detects a lost or replaced table. Keep these records with the database backup.

Instance replacement locks the current administrator grant in the write transaction. Personal replacement checks the live human and holds a shared lock on the instance row while comparing revisions. Concurrent first writes compete for one unique row. The database is authoritative for both layers, including their revisions and format.

The [Redis cache](../../mp-backend/internal/redis/preferences.go) stores the two JSON payloads separately for 15 minutes. A read obtains live access, matching format, revisions and content digests from one PostgreSQL snapshot. The Redis keys include the installation, section, account scope, revision and digest. A committed change makes the former key ineligible immediately. Missing, damaged or unavailable cache entries fall back to a fresh database snapshot. Redis never grants administrator rights.

To introduce another preferences section, register its key and initial defaults, define its format, write policy and request validation, and use the same section-scoped repository and cache. The browser currently exposes only the theme routes.

## Legacy client preferences

The [preference scope model](../../app/server/src/mp_crm/presentation/preference_scopes.py) combines factory defaults, instance overrides and per-user overrides. Stored overrides are sparse and grouped by scope. Global settings include appearance, localization and notifications. Object-scoped settings include table columns and widths, active views, kanban fields and calendar sizing.

The [preference service](../../app/server/src/mp_crm/presentation/preference_service.py) validates and persists the actor's settings. [Client preferences](../../app/client/src/core/preferences) resolve effective state and coordinate writes and feedback. Theme startup also uses a local theme cookie for initial rendering.

Every new preference needs a defined owner, scope, validation and default. [Configuration](CONFIGURATION.md) owns portable instance defaults, while each user's overrides stay attached to their account.
