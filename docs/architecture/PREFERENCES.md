# Preferences

## Browser theme in Go

The personal key `enhancedFocus` enables a thicker [keyboard indicator](UI_COMPONENTS.md#field-states-labels-and-actions) only when its value is `true`. Disabling it or resetting the interface removes the key. The [entry hook](../../mp-frontend/src/entry-preferences.ts) applies the setting at the document root for shared controls and portals. It ignores the instance layer for this key and clears the indicator override at sign-out.

The [Go theme API](../../mp-backend/internal/api/web/theme.go) exposes two independent layers of the `theme` settings section. The instance supplies the defaults for all accounts. Each person can store overrides on their own account. The same document can contain the light and dark modes. A client chooses the active mode and applies a personal value in preference to the instance value for the same key. If neither layer has a key, use the built-in frontend default. The [React entry flow](CLIENT_RUNTIME.md#theme-documents) reads both layers after authentication and syncs explicit `mode` and `locale` choices at sign-in. The [appearance editor](CLIENT_RUNTIME.md#theme-documents) stores the workspace dimensions and independent light and dark palettes in these layers. [Storybook drafts](CLIENT_RUNTIME.md#workspace-and-preview-colors) remain separate.

Every operation uses [browser authentication](../ARCHITECTURE.md#browser-and-integration-api-contracts) and returns the same state on success. Use a session cookie and send `X-CSRF-Token` and the trusted origin for writes. These routes have no public v1 equivalent. GET and PUT responses use `Cache-Control: no-store`.

| Method and path | Who | Request |
| --- | --- | --- |
| `GET /api/web/theme` | Signed-in human | No body. Read the instance defaults, caller's overrides and current `canManage`. |
| `PUT /api/web/admin/theme` | Human administrator | Replace all instance values using the observed `theme.revision`. |
| `PUT /api/web/theme/preferences` | Signed-in human | Replace only the caller's overrides using both observed revisions. |

The initial `200` response has the following shape. `canManage` is true for administrators. Clients can use it to decide whether to offer editing of instance defaults. Personal edits require no per-key grants.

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

The [settings menu](NAVIGATION.md#settings-menu) uses the shared layer for **General** and the personal layer for **Interface and region**. Resetting sizes and colors removes only the keys recognized by the shell. Mode and language can be reset independently. The shared controls show **Use browser settings** when the instance has no value. Selecting this option removes the corresponding key. Both pages illustrate the [regional date format](../../mp-frontend/src/ui/calendar-values.ts) of the selected language. The personal preferences reset also removes the recognized shell overrides. Unknown entries survive these actions. Saving an appearance preview requires confirmation. A cancelled preview makes no request. The [automatic save rules](#preference-autosave) apply to direct personal choices of mode, language and accent and to the sidebar width outside a preview.

### Format and conflicts

* `values` is a flat object of up to 4,096 atomic keys. A key contains 1–160 ASCII characters in nonempty dot-separated segments made of letters, digits, underscores and hyphens. Dots do not imply traversal. An object or array value replaces the entire value at its key. JSON null is a value. Removing a key restores inheritance.
* The server validates the envelope and preserves opaque JSON values. The renderer owns the supported keys, data types, palettes, ranges and fallbacks. Treat values as data. Apply only recognized settings and retain unknown entries when editing a supported format.
* The frontend owns `formatVersion`. Use an integer from 1 through 9,007,199,254,740,991. Changes to ordinary values within a format keep personal overrides. A different format hides incompatible overrides and exposes an empty personal document at revision zero. Reverting the format before that person writes again restores their previous overrides. The first personal replacement for the new format supersedes the older document. A client that cannot interpret the format should leave the stored values untouched.
* `revision` is a server-managed counter for each section and layer. A successful replacement increments it even for a reset. A personal save also checks `themeRevision` so an editor based on previous defaults cannot overwrite newer choices. On `409 theme_conflict` reload the current state, reconcile local edits and submit with the new revisions. Preserve unsaved input on a network failure and refresh before retrying.
* Send `application/json` without query parameters or an idempotency key. A write accepts at most 1 MiB and 32 nested containers including the envelope. Duplicate properties, unknown envelope members, invalid keys and absent required values return `400 invalid_theme`. The server returns `413 request_too_large` for oversized bodies and `415 unsupported_media_type` for unsupported media types. The caller cannot select an owner.
* Errors use `{"error":"code"}`. A missing session returns `401 unauthorized`. An unauthorized instance save returns `403 theme_forbidden`. Origin and CSRF failures use the standard browser errors. A storage failure can return `503 theme_unavailable`.

## Workspace settings

The `workspace` section uses the same [format and conflict rules](#format-and-conflicts) as the theme, with independent revisions. Its response contains `workspace` (defaults with `formatVersion`), `personal` and `canManage`. The server also returns `aclRevision` with its permission hints when a catalog is available. This counter belongs to the access policy. It can advance independently of either settings document, including on membership changes. The browser discards old reads and acknowledgements that would restore an earlier permission or document revision. The current client supports format 1. Errors use the section name, including `invalid_workspace` and `workspace_conflict`.

| Browser operation | Document |
| --- | --- |
| `GET /api/web/workspace` | Read both layers for the signed-in person. |
| `PUT /api/web/admin/workspace` | An administrator replaces defaults with `formatVersion`, `revision` and `values`. All signed-in users can read this document. |
| `PUT /api/web/workspace/preferences` | A person replaces their own overrides with `workspaceRevision`, personal `revision` and `values`. |

[General and personal settings](../../mp-frontend/src/workspace/Settings.tsx) use the [workspace adapter](../../mp-frontend/src/workspace/preferences.ts). In **General**, administrators choose available [currencies](#currency-choices) and [phone regions](#phone-regions) as two independent sets of tags, then choose the defaults. Both sets and their defaults belong to the instance.

**Interface and region** supports personal overrides of Kanban width, task day start, first day of the week and time zone. Existing `interfaceMode` and `accentColor` values still apply for compatibility. The accent picker saves `light.roles.primary` and `dark.roles.primary` together in the personal theme. The advanced editor can still set them independently. Resetting the picker removes both personal overrides. The [shell resolver](CLIENT_RUNTIME.md#theme-documents) then uses the shared roles, the legacy workspace accent or Neutral. The interface mode selector remains hidden. [Notification channels](GO_PUSH.md#browser-preferences-and-connection) have their own **Notifications** page. The [navigation editor](NAVIGATION.md) stores the common menu under `navigation` and personal folder expansion under `sidebarFolders`.

The `timeZone` key holds a named time zone. **General** shows the CRM default independently of the administrator's personal choice. **Use browser settings** removes the instance key so the default follows each device. A named zone stays fixed even if it matches the current device. **Interface and region** shows the effective zone and identifies inheritance. Selecting a name pins it for this account even if it matches the CRM default. Resetting the field removes the personal key, restoring the current and future CRM default. The calendar uses the effective zone for timed events and keeps date-only values on their civil dates.

The `firstDayOfWeek` setting in **General** accepts `monday` (default) or `sunday`. A personal choice in **Interface and region** overrides it until reset. [Calendar controls](../../mp-frontend/src/ui/calendar-values.ts), calendar views, resource availability and the Next week shortcut follow this setting. The personal `taskNavigation.weekStart` selects `calendar` (default) or `today` for the Week filter and tab. The workspace adapter reads legacy explicit `monday` and `sunday` values as calendar mode and a personal first day if no newer override exists. A missing selection inherits the shared first day. The next personal save persists this conversion under the existing revision check.

[Card width](RECORD_CARDS.md#panel-and-navigation) uses the workspace or personal `cardWidth` value for one column within the [card limits](../../mp-frontend/src/ui/card/card-layout.ts). The personal Boolean `cardExpanded` applies to newly opened cards across objects. It takes precedence over the source’s initial size and leaves the choice of panel or dialog intact. With no valid override the source rule determines the initial size. A failed preference save leaves the saved choice intact and refreshes the current revision for a retry.

[Record view settings](../../mp-frontend/src/workspace/record-view-settings.ts) use one atomic `recordViews.<object>` key per object in each workspace layer. Saved views and their permissions remain separate from these [display preferences](RECORD_VIEWS.md). The [global calendar](GO_PRESENTATION.md#object-and-global-calendars) reads the personal `calendar` document and falls back to the workspace document when absent. A source's visibility key is its object key, `inbox`, task list UUID or `crm-<Object>` task scope. Hiding an object's events leaves the task source for that object selectable independently. The view adapter keeps the submitted choice visible until the workspace query observes the acknowledged revision. Rapid changes to the same document are combined while a write is pending. The latest edit is sent with the returned revisions even if the user has since navigated to another object.

The [task workspace](RECORD_VIEWS.md) stores optional tabs by scope in the personal `taskViews` document. Existing `board` entries are ignored because the tab is permanent. The `task:assignee:<scope>`, `task:week:<scope>` and `task:boards:<scope>` entries in `recordViews.Task` keep visible fields separate. Week columns always follow date order. The personal [`taskNavigation` document](../../mp-frontend/src/workspace/task-lists.ts) holds `weekStart` and a `crm` map of label, icon and color overrides keyed by source. These overrides leave the published CRM object and other users' menus unchanged. Ordinary list appearance belongs to the list record. The optional `personal` array stores ordered folder IDs and labels and list IDs with a nullable parent folder ID. List names and access come from the current query. The optional `collapsed` map uses the section and folder ID as its key. [Task menu edits](NAVIGATION.md#task-lists-and-folders) use the same revision check and workspace updates as other personal settings. A failed save leaves the draft visible and offers a reload. The selected tab, selected board and expanded backlog are local to the browser tab.

The workspace adapter serializes saves per signed-in user. A queued personal patch can reuse newer revisions from the cache if every patched key is unchanged in both layers. This preserves independent choices such as card sections and column widths when both editors start from the same document. For conflicting edits the adapter retains the original revisions so the server can reject the stale write.

A [related table](LAYOUTS.md#related-tables) saves optional ordered `columns` and sparse pixel `widths` per reader. [The preference key](../../mp-frontend/src/workspace/useRelationColumns.ts) uses `relatedTable.<layout scope>.<field>.<target>` for the expanded table and adds `.embedded` for the inline version. The scope distinguishes the source object and layout, so moving a section or opening another record preserves the selection. If the longer key exceeds 160 characters, both keys use the hex SHA-256 digest of the composite identity. A placement with an imported preference keeps its original `relatedTable.<uuid>` base. The renderer overlays valid choices on the corresponding shared table, resolves columns against the reader's schema and retains shared selection criteria and totals. Missing or invalid settings leave shared choices in force.

The [dashboard](GO_PRESENTATION.md#dashboard-datasets-and-table-totals) uses the atomic `dashboard` key. The document contains one to fifty tabs, a starting tab and the widget queries and grid coordinates. A personal document overrides the whole shared layout. Restoring the shared dashboard removes just that personal key. The client rejects overlapping widgets, duplicate IDs and a missing starting tab. Each reader requests its own authorized data. Shared settings are visible to all signed-in users, including titles and filter values.

Resetting a personal field removes its override and shows the shared value during the request. Confirming the reset in **Interface and region** removes the personal interface mode, accent, Kanban width, task day start, first day of the week and time zone. It separately removes the theme mode, language and [appearance customizations](CLIENT_RUNTIME.md#theme-documents). The reset preserves notification preferences, navigation state, calendar, record views and unknown keys. Reset notification preferences separately on **Notifications**. Each section saves independently, so one can succeed while the other still needs attention.

### Calendar timing

[General](../../mp-frontend/src/workspace/Settings.tsx) and [Calendar settings](../../mp-frontend/src/workspace/CalendarSettings.tsx) share the same [two controls](../../mp-frontend/src/workspace/CalendarTimingFields.tsx) for administrators with `canManage`. **Save** or **Apply** writes `workspace.values.calendarTiming` as a two-element array of minutes, in the order `[resizeStep, defaultDuration]`. The [workspace adapter](../../mp-frontend/src/workspace/preferences.ts) treats the pair as one value during conflict resolution. A missing or invalid pair uses `[15, 30]`. Personal values cannot override this setting. Opening the dialog and changing only the shared pair leaves personal display and source choices untouched. A rejected save keeps the draft for review and refreshes the workspace revision.

The resize step can be 5, 10, 15 or 30 minutes. Offer positive multiples of the step through 60 minutes and then 90, 120, 150, 180, 210 and 240 minutes. Changing the step rounds an incompatible default duration up to the next available choice and explains the change before confirmation. For example, switching from 15 to 10 rounds 45 minutes up to 50. These limits apply only to the default duration for a click in free time. An interval selected or [resized in the calendar](GO_PRESENTATION.md#object-and-global-calendars) can be shorter or longer.

### Currency choices

**General** stores an ordered array of codes in `workspace.values.availableCurrencies` and an optional code in `workspace.values.defaultCurrency`. Both keys ignore personal overrides. Missing or empty lists use the full [currency catalog](../../mp-frontend/src/ui/currencies.ts). Keep its codes stable across browser versions when refreshing the list from Intl. The client localizes names and symbols, removes duplicate and unknown choices on read and ignores an unavailable default. Removing a default from a nonempty selection clears that default in the same settings draft. Clearing the entire selection makes every code available again.

For both currencies and phone regions the [settings editor](../../mp-frontend/src/workspace/Settings.tsx) checks the selected default against the current list before saving. The [writer](../../mp-frontend/src/workspace/preferences.ts) repeats that check after merging a newer revision. A conflicting draft keeps the excluded code visible in the comparison and requires an available selection or a reset. Existing records keep their stored values.

The [field builder](../../mp-frontend/src/workspace/BuilderParameters.tsx), [amount control](../../mp-frontend/src/ui/CurrencyControl.tsx) and manual workflow prompts use this list. For an empty amount, the browser suggests the field's `settings.defaultCurrency` if available and otherwise uses the shared default. Without either choice, the unit stays empty. An existing amount, including a complete field `defaultValue`, keeps its own unit. A fixed `settings.currency` always takes precedence over suggestions. An excluded fixed code remains visible without a selectable alternative.

Changing the list never converts amounts or edits definitions. Saved codes outside the menu retain their display and can be replaced by choosing an available currency on variable fields. The [record write contract](FIELD_VALUES_GO.md#factory-types) remains the same for all clients, imports and automations. These optional settings need no data migration.

### Phone regions

The [phone catalog](../../mp-frontend/src/ui/phone-regions.ts) uses the countries supported by `react-phone-number-input`, with localized names and calling codes. The workspace stores an ordered array of region codes in `availableCountries`, an optional `defaultCountry` and the existing `displayFormat`. The client ignores personal overrides, duplicate codes, unsupported codes and unavailable defaults. A missing or empty list enables the entire catalog, including on older installations. A nonempty list limits manual choices. Removing the default from this list clears it in the same settings draft. Regions such as `RU` and `KZ` share the calling code `+7` and remain separate choices.

The [field builder](../../mp-frontend/src/workspace/BuilderParameters.tsx) offers the available regions for `phone` and `multi_phone`. An available field `settings.defaultCountry` takes precedence over the workspace default. If it becomes unavailable, the shared default applies without rewriting the definition. An empty input starts without a region when neither applies. Inline table edits use the same precedence for national input.

The [phone control](../../mp-frontend/src/ui/PhoneControl.tsx) filters the picker in forms, contacts, collections and workflow prompts. Typing or pasting an international number and displaying a saved number always use the full catalog. Changing the menu leaves existing numbers and the [validation contract](FIELD_VALUES_GO.md#international-phone-numbers) for API writes, imports and automation unchanged.

## Preference autosave

The [settings page](../../mp-frontend/src/workspace/Settings.tsx) edits personal workspace preferences. [Entry preferences](../../mp-frontend/src/entry-preferences.ts) own the signed-in theme, including changes made in the account menu. Both use [the same queue](../../mp-frontend/src/workspace/usePreferenceAutosave.ts) independently. The first edit starts a write as soon as the initial revisions are available. If the initial theme read fails, the account menu keeps the new choices visible and offers retry or discard on the current screen. Retry obtains the missing revision before writing. Controls show the proposed values immediately. A pending write or read leaves other settings editable. Each response acknowledges only submitted keys. Any newer choices form one follow-up patch against the returned revisions. Personal resets remove overrides. Shared language, theme and appearance previews retain explicit confirmation. A search for another setting on the same page suspends the preview and keeps the draft available for editing, saving or cancellation. The first edit fixes the revision for the whole draft. The form and preview continue to display that version plus the proposed changes when saving another preference refreshes both layers. The latest permissions still determine access. After a failed explicit write, reapplying reads the latest document and compares the proposal with the original values. Incompatible changes require a second decision against the reviewed revision. The CRM time zone, currency choices and phone defaults share one explicit **Save** action. Only changed keys enter the queue. The form remembers each edited key at its first edit. Other keys follow the latest workspace revision. A concurrent change to an edited value shows the server and local choices before submission.

On HTTP 409, read the latest revisions and [compare](../../mp-frontend/src/workspace/merge-settings.ts) the original, proposed and server values. Reapply independent changes once automatically. The client compares notification channels and the badge separately, including their defaults when an override was absent. The API still writes one complete `notifications` value. The [shared review dialog](../../mp-frontend/src/ui/EditConflict.tsx) presents each incompatible value independently for personal preferences, shared settings, appearance and calendar timing. Keeping one server value preserves unrelated edits. Cancel returns to the complete draft. When all choices already match the server, the client skips the write. A retry uses the reviewed revisions, so a later change still triggers a comparison.

A transport failure keeps the entire pending patch for correction or retry. Retry reads both layers first. If the previous request committed despite a lost response, compare subsequent edits with those acknowledged values. This preserves a later reversal of the first toggle. [Save feedback](../../mp-frontend/src/workspace/PreferenceFeedback.tsx) shows one [confirmation](CLIENT_RUNTIME.md#record-views-and-feedback) after both queues finish and keeps each failed document's actions available until resolution.

## Persistence and server cache

The [account repository](../../mp-backend/internal/postgres/preferences.go) stores one PostgreSQL document per section and owner. A null owner denotes the instance. The unique constraint covers null owners too. Deleting an account removes its personal documents. The registration seal records the store identity so publication detects a lost or replaced table. Keep these records with the database backup.

Instance replacement locks the current administrator grant in the write transaction. Personal replacement checks the live human and holds a shared lock on the instance row while comparing revisions. Concurrent first writes compete for one unique row. The database is authoritative for both layers, including their revisions and format.

The [Redis cache](../../mp-backend/internal/redis/preferences.go) stores the two JSON payloads separately for 15 minutes. A read obtains live access, matching format, revisions and content digests from one PostgreSQL snapshot. The Redis keys include the installation, section, account scope, revision and digest. A committed change makes the former key ineligible immediately. Missing, damaged or unavailable cache entries fall back to a fresh database snapshot. Redis never grants administrator rights.

An operator can clear this installation’s reconstructible theme entries during maintenance with [`mpcrm cache clear`](GO_CLI.md#cache-clear). A subsequent read repopulates them from PostgreSQL.

To introduce another preferences section, register its key and initial defaults, define its format, write policy and request validation, and use the same section-scoped repository and cache.

## Delegated workspace actions

`GET /api/web/workspace`, `PUT /api/web/workspace/preferences` and `PUT /api/web/admin/workspace` return the same workspace snapshot. Administrators receive `canManage: true`. For a delegated human account, the optional `adminActions` map contains only resources with current grants. An empty map explicitly disables both modules. When older snapshots omit the map, the browser infers available modules from the authorized record catalog. For example, `{"jobs":["read"],"storage":["read","update"]}` offers queue monitoring and storage settings. The [resource policies](ACL.md#file-and-administration-permissions) define the available actions. The [workspace](../../mp-frontend/src/workspace/Workspace.tsx) uses `crm` and `tasks` to select module entries. Planning objects belong to Tasks. See [entry and route ownership](NAVIGATION.md#entry-and-route-ownership) for how the workspace chooses the landing page. Editing a subsection requires its read grant. The theme response omits this map.

Objects, Catalogs and Translations use `metadata.read`, `catalogs.read` and `localization.read` respectively. The user, group and role directories use `users.read`, `groups.read` and `roles.read`. Their record lists still depend on the object catalog returned to that user. The [saved view editor](QUERY_API_GO.md#saved-views) combines `sharedFilters.update` with the current object's permissions to offer shared filter presets. An administrator can also publish complete shared views.

The [reader](../../mp-backend/internal/postgres/preferences.go) projects these navigation hints from the active publication and the same [role membership](../../mp-backend/internal/postgres/object_acl.go) as the [resource checks](ACL.md#file-and-administration-permissions). The workspace query reads the publication digest and membership with the two preference revisions. A mismatch with the in-memory catalog suppresses delegated hints until the catalog catches up. The cache stores only the preference documents. Each protected operation checks live permissions independently, including any consumer or record permissions required by that operation.
