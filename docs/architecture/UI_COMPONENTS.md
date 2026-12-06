# UI Components

[Application styles](../../app/client/src/styles) define the theme foundation, field controls and specialized record and presentation surfaces. Nuxt UI supplies base controls, while [shared components](../../app/client/src/core/ui) own application-level behavior such as record picking, confirmation, option pills, icon resolution and focus handling.

Record editors render through field handlers in [client fields](../../app/client/src/core/fields). A field's semantic display, editor, formatting and interaction belong to its handler and shared surfaces. This preserves equivalent editing behavior across forms, table cells and cards.

New views should reuse the application components and theme values and localize user-visible strings. Browser scenarios verify keyboard and pointer interactions, responsive presentation and editing geometry. See [testing](../TESTING.md#user-interface-testing).

## Local icons

Use [AppIcon](../../app/client/src/core/ui/AppIcon.vue) for application icons, including identifiers read from stored records, navigation and actions. Its catalogue preserves application aliases, legacy `i-tabler-` and `i-lucide-` prefixes and picker spellings such as `align-left2`. Retired Tabler names such as `align-justified` retain the glyph used by their former Tabler Vue aliases. Unknown identifiers use the object glyph. The picker includes outline icons, provides translated labels and search terms for curated entries, and stores the selected ID. Existing filled identifiers still render. The picker adds the next page near the bottom of the scroll area and shows the scrollbar while scrolling.

The [Vite icon plugin](../../app/client/build/tabler-icons.ts) reads the published Iconify Tabler collection during compilation. The [supported names list](../../app/client/build/tabler-icon-names.json) preserves the icon set already available in MP CRM. When updating the collection, keep each supported glyph resolvable and update the list deliberately when expanding the picker. Curated AppIcon glyphs ship with the application. The picker index and optional glyphs load separately from the same origin. The Markdown editor loads its small synchronous command set with the editor. All three use Iconify's offline Vue renderer with icon data. Tabler outlines inherit the stroke width from the SVG root so callers can retain their own sizing and stroke settings. Nuxt UI's internal icons use its existing local Vite bundle.

The client CI build uses Vite's production manifest to check that the catalogue and its glyph partitions stay lazy and that the partitions have no additional chunk dependencies. The existing gzip budgets are 64,000 bytes for the catalogue with its transitive dependencies outside the startup graph plus the largest partition, and 4,000 bytes for any optional glyph partition. To run the same check locally, use `pnpm --dir app build --manifest` followed by `node app/client/scripts/check-icon-budget.mjs app/client/dist`.
