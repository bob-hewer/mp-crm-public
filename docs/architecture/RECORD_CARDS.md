# Record Cards

The [record opening host](../../app/client/src/core/records/views/RecordOpeningHost.vue) combines opening context with the configured presentation. A record can open in a route, dialog or panel stack. The [card](../../app/client/src/core/records/views/RecordCard.vue) renders the applicable layout, data, sections and capabilities while the create surface owns unsaved record data.

Draft preparation and inline editing track changes against the original record version. Field validators and server draft preview supply feedback. Saving uses the same authorized record commands as other surfaces. Departure handling protects unsaved changes at the hosting boundary.

Cards share relation, collaboration and action mechanisms with record workspaces. Reuse card projection and opening services when linking a record from another feature so lifecycle and nested navigation remain consistent.
