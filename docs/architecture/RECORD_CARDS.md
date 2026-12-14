# Record Cards

## Data for a card

The [React editor components](CLIENT_RUNTIME.md#live-records-in-react) can bind CRM fields to a saved record. The [Storybook views](CLIENT_RUNTIME.md#record-views-and-feedback) use local sample data. A full record route, a creation workflow and the auxiliary panels below still need screen integration.

1. Request the [layout and authorized schema](LAYOUTS.md#loading-an-editor) for the active identity and object. If a form creates related nodes of another type, obtain that object's editor schema too. Values and field descriptions have separate lifetimes.
2. For a saved card use the first [live page](LIVE_UPDATES.md#live-pages) as the initial projection and retain its `version`. Use `GET /api/web/records/{object}/{id}` for a standalone detail read or when the screen needs [detail warnings](RECORDS.md#errors-and-warnings). Do not repeat the read just to populate fields already delivered over the socket.
3. For each creation form open a separate [private draft](RECORDS.md#editing-a-server-side-draft). Track its UUID and `revision` across reloads. A draft can contain new related nodes as well as references to saved records.
4. Request [related display paths](QUERY_API_GO.md#related-display-fields) explicitly. Keep `relatedValues` out of writes. A missing value can reflect restricted access. Never turn it into an explicit clear. Apply [navigation hints](RECORDS.md#relation-labels-and-navigation) to each member separately, including mixed collections.
5. Use field descriptions, row values, [rule states](FIELD_VALUES_GO.md#field-state-on-the-form) and available [row actions](QUERY_API_GO.md#object-catalog-and-row-actions) together. The global [hidden setting](GO_METADATA.md#hidden-record-fields) excludes a field from record responses. A control suppressed only by presentation can still supply an authorized rule input.
6. Load the [attachment tree](GO_ATTACHMENTS.md#expand-the-attachment-tree), [discussion](GO_COLLABORATION.md), [history](GO_HISTORY.md) and [workflow actions](GO_WORKFLOWS.md#discover-and-invoke-actions) as needed. Expand a file branch in place, one page at a time. For the Files badge request the [file count](GO_ATTACHMENTS.md#file-count) on the root page. Never walk every related record in the browser to calculate it. For the Tasks badge request `includeTotal` from the [task workspace](GO_TASKS.md) with scope `children` for direct subtasks or `context` for tasks attached to the record. A missing total is unknown. A returned zero denotes an empty result.

## Editing and leaving

Keep local text separate from the last parsed value and the accepted server state. Check local constraints before submitting a change. An unfinished number is still an edit. A local validation failure should keep it available for correction. Use [validation without saving](FIELD_VALUES_GO.md#browser-editor) for checks requiring server state when leaving a field or attempting to save. A successful check cannot reserve a value or guarantee a later commit.

Submit changed fields through the [record editing session](CLIENT_RUNTIME.md#saving-a-field). Use the latest confirmed version and check whether the values being edited have changed since editing began. Use [membership deltas](RECORDS.md#atomic-membership-edits) when the editor has a partial list. A saved card and a [draft graph](RECORDS.md#saving-a-draft-graph) have different write and retry rules. Bind errors to the submitted node, field and row at the time of submission. Discard feedback superseded by newer input. Preserve local edits across conflicts and [live updates](LIVE_UPDATES.md#editing-and-concurrent-saves). Confirm abandonment before deleting a draft.

## Planned presentation

A responsive card can appear in a route, dialog or panel stack. The host owns the return destination and protects unsaved work on departure. The same field and edit behavior should apply in every host. Clicking read-only content should retain copy, viewer and permitted link actions without entering edit mode. The renderer can position a related display value alongside local controls while keeping it read-only. Request its schema and data separately from the layout's local dependencies.

Layout authoring can preview swaps of fields, widgets, rows, sections and tabs. Hit testing should follow preview geometry independently of animation. To reverse a swap in one gesture, cross the displaced item's current midpoint along its movement axis. If an overlap already puts the pointer past that midpoint, require movement back toward the displaced item. These interactions belong to the renderer. The server stores an [opaque layout document](GO_METADATA.md#editor-layouts).
