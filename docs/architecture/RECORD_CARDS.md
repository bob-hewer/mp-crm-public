# Record Cards

## Data for a card

The browser API supports saved records, private creation forms and read-only related values. The [React application](CLIENT_RUNTIME.md) currently provides its entry flow. The presentation guidance below applies when integrating the card renderer.

1. Request the [layout and authorized schema](LAYOUTS.md#loading-an-editor) for the active identity and object. If a form creates related nodes of another type, obtain that object's editor schema too. Values and field descriptions have separate lifetimes.
2. For a saved card load `GET /api/web/records/{object}/{id}` and keep the returned `version`. Open a separate [private draft](RECORDS.md#editing-a-server-side-draft) for each creation form. Track its UUID and `revision` across reloads. A draft can contain new related nodes as well as references to saved records.
3. Request [related display paths](QUERY_API_GO.md#related-display-fields) explicitly. Keep `relatedValues` out of writes. A missing value can reflect restricted access. Never turn it into an explicit clear. Apply [navigation hints](RECORDS.md#relation-labels-and-navigation) to each member separately, including mixed collections.
4. Use field descriptions, row values, [rule states](FIELD_VALUES_GO.md#field-state-on-the-form) and available [row actions](QUERY_API_GO.md#object-catalog-and-row-actions) together. The global [hidden setting](GO_METADATA.md#hidden-record-fields) excludes a field from record responses. A control suppressed only by presentation can still supply an authorized rule input.
5. Load the [attachment tree](GO_ATTACHMENTS.md#expand-the-attachment-tree), [discussion](GO_COLLABORATION.md), [history](GO_HISTORY.md) and [workflow actions](GO_WORKFLOWS.md#discover-and-invoke-actions) as needed. Expand a file branch in place, one page at a time. Never walk every related record when opening a card.

## Editing and leaving

Keep local text separate from the last parsed value and the accepted server state. Check local constraints before submitting a change. An unfinished number is still an edit. A local validation failure should keep it available for correction. Use [validation without saving](FIELD_VALUES_GO.md#browser-editor) for checks requiring server state when leaving a field or attempting to save. A successful check cannot reserve a value or guarantee a later commit.

Submit changed fields with the version the user edited. Use [membership deltas](RECORDS.md#atomic-membership-edits) when the editor has a partial list. A saved card and a [draft graph](RECORDS.md#saving-a-draft-graph) have different write and retry rules. Bind errors to the submitted node, field and row at the time of submission. Discard feedback superseded by newer input. Preserve local edits across conflicts and [live updates](LIVE_UPDATES.md#editing-and-concurrent-saves). Confirm abandonment before deleting a draft.

## Planned presentation

A responsive card can appear in a route, dialog or panel stack. The host owns the return destination and protects unsaved work on departure. The same field and edit behavior should apply in every host. Clicking read-only content should retain copy, viewer and permitted link actions without entering edit mode. The renderer can position a related display value alongside local controls while keeping it read-only. Request its schema and data separately from the layout's local dependencies.

Layout authoring can preview swaps of fields, widgets, rows, sections and tabs. Hit testing should follow preview geometry independently of animation. To reverse a swap in one gesture, cross the displaced item's current midpoint along its movement axis. If an overlap already puts the pointer past that midpoint, require movement back toward the displaced item. These interactions belong to the renderer. The server stores an [opaque layout document](GO_METADATA.md#editor-layouts).
