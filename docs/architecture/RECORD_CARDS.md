# Record Cards

The [record opening host](../../app/client/src/core/records/views/RecordOpeningHost.vue) combines opening context with the configured presentation. A record can open in a route, dialog or panel stack. The [card](../../app/client/src/core/records/views/RecordCard.vue) renders the applicable layout, data, sections and capabilities while the create surface owns unsaved record data.

Draft preparation and inline editing track changes against the original record version. Field validators and server draft preview supply feedback. Saving uses the same authorized record commands as other surfaces. Departure handling protects unsaved changes at the hosting boundary.

Clicking a read-only value leaves its inline editor inactive. Copy controls, links and viewers remain available where the field provides them.

Cards share relation, collaboration and action mechanisms with record workspaces. Reuse card projection and opening services when linking a record from another feature so lifecycle and nested navigation remain consistent.

The layout editor previews swaps of fields, widgets, rows, sections and tabs through the [shared pointer adapter](UI_COMPONENTS.md#pointer-drag). To reverse a swap in the same gesture, the pointer must cross the displaced item’s current midpoint along the axis on which it moved. When the displaced item still covers the previous hit beyond this midpoint, the pointer must move toward the displaced item to reverse the swap. Hit testing uses the preview layout geometry independently of the swap animation.

Related-record fields use the same layout placements as the card's own fields and display read-only values. Their visibility rules use the related record. A legacy personal selection appears in the fixed group if the active layout variant has no placement for it. Layout authoring works with the published placements independently of personal selections.
