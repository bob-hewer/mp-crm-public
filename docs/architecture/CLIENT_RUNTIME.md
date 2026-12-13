# Client Runtime

## React development client

`mp-frontend/` is the TypeScript client for the Go rewrite. It includes browser sign-in, registration and a protected development landing page. The [web IAM contract](../ARCHITECTURE.md#browser-and-integration-api-contracts) defines the entry states and credentials. The [browser access contract](../ARCHITECTURE.md#browser-access-and-frontend-development) describes how Caddy routes requests to Vite and Go.

### Entry and navigation

The [React entry point](../../mp-frontend/src/main.tsx) creates the TanStack Query client and Lingui instance once and makes them available to components through providers. React Router owns navigation. The client checks the web IAM entry state before showing protected content. For an authenticated user, the requested path, query and fragment remain in place. If sign-in or first administrator setup is required, the client retains the internal destination through the form flow. A directly opened login form has the landing page as its default destination. The API never accepts a return URL and never redirects a credential-bearing request. An unavailable IAM shows a retry action at the current address. Retrying a failed status check must not resubmit a password or repeat a registration. If a background check fails while the user is filling in the login or setup form, the client keeps that form mounted and disables submission until the check succeeds. Unsent credentials stay in the form. A failed check after a successful login shows only the recovery screen. Protected content requires a successful status check.

For registration, the [form](../../mp-frontend/src/AuthForm.tsx) explains the username, email and new password rules before submission and associates validation messages with each input. The [client checks](../../mp-frontend/src/iam-registration.ts) count Unicode code points for password length. [Go IAM](../../mp-backend/internal/iam/password.go) makes the final decision, including domain validation. Existing users can sign in without passing the new account checks. The [IAM client](../../mp-frontend/src/iam.ts) recognizes errors by status and code. Unknown responses use a localized fallback. A sign-in limit gives no countdown because the service does not provide a retry time.

Use `/register#invitationKey=<encoded-key>` for an invitation. A URL fragment does not travel in HTTP requests. The client removes the fragment from the address and submits the key only to the registration endpoint. Reloading after removal requires reopening the invitation. Registration creates the account, and a separate login establishes its session. Add future CRM screens inside the authenticated routes. Each data endpoint remains responsible for authorization.

[Lingui initialization](../../mp-frontend/src/i18n.ts) selects the first supported language in the browser's preference list by base language, with English as the fallback. Components look up message IDs in the [English and Russian catalogs](../../mp-frontend/resources/i18n/). Add interface text to both catalogs. Tailwind CSS runs through the [Vite plugin](../../mp-frontend/vite.config.ts) and the [shared stylesheet](../../mp-frontend/src/styles.css).

The Tailwind theme sets `--font-sans` to locally hosted Nunito Sans for the React client and Storybook. Controls inherit the default family. The [typography stories](../../mp-frontend/src/ui/Typography.stories.tsx) and Vite development entry also load [alternative font declarations](../../mp-frontend/src/ui/preview-fonts.css) for comparison. Browsers request font files as needed. The production entry excludes these alternatives.

Use the [typography adapter](../../mp-frontend/src/ui/typography.ts) for text roles and sizes. Components with a text size option accept `TextSize` and use `textClasses(role, size)`. For example, `textClasses('code', 'sm')` keeps the monospace family and weight while changing the size. The component size `md` maps to Tailwind `text-base` (1rem). Keep utility names explicit so Tailwind can discover them at build time.

The [type scale stories](../../mp-frontend/src/ui/TypeScale.stories.tsx) compare these defaults with an editable preview, including intermediate sizes outside the component API. The gap between blocks applies to the whole preview. Copy settings to share the selected classes. Edits stay in the story until reset or reload and never change the application.

The [order preview](../../mp-frontend/src/ui/OrderPreview.stories.tsx) shows the same roles together in a sample order without an API connection. Use the matrix to edit each role independently. The minus and plus buttons in the size column step all roles through the named Tailwind sizes from `xs` to `5xl`. Each role stops at its own limit. Intermediate pixel values move to the nearest named size in the selected direction. The typeface and vertical gap apply to the entire sample. Drag the floating panel by its handle or focus the handle and use the arrow keys. Home restores its position. The panel overlays the order without changing its layout.

The [appearance editor](../../mp-frontend/src/ui/OrderThemeEditor.tsx) uses neutral palettes from the installed Tailwind version. Light and dark themes have independent page, card, text, border, divider and shadow settings. Switching themes or collapsing the panel preserves edits until reload. Reset applies to the selected tab only. Copy all exports shared typography and both themes, including their button styles. The preview and its settings panel are Storybook-only.

The [button comparison](../../mp-frontend/src/ui/OrderButtons.tsx) displays Base UI buttons in rows by visual variant. Select a row name to edit its Tailwind color, radius and border width for the active theme. All sizes in that row share the same normal, hover and pressed colors and opacity for fill, border and text. Auto mode follows interaction. Select a state to inspect it across the grid. These are exploratory styles confined to the order story.

**Tailwind preview tokens.** Each editor choice selects a complete Tailwind class or updates a theme variable on the sample or button row. The [stylesheet](../../mp-frontend/src/styles.css) registers semantic colors, border widths, opacity, font families and text metrics. The static Tailwind theme keeps palette tokens available when the selected shade has no matching class in the source. The Nunito Sans axis uses the companion token `--font-sans--font-variation-settings` consumed by `font-sans`.

The [appearance adapter](../../mp-frontend/src/ui/order-theme.ts) resolves palette names to Tailwind variable references. The [button adapter](../../mp-frontend/src/ui/button-preview.ts) supplies one set of color and opacity tokens per variant row. State changes select the corresponding utilities, including Tailwind opacity modifiers. Keep runtime overrides scoped to the preview. Components should consume the same utilities without assigning visual CSS properties directly.

**Tailwind sizes.** In Order Preview, open Sizes in the floating panel to tune the scale from `xs` through `5xl`. Each row shows the matching Tailwind utility. Changing the font size updates all uses of that utility in the sample, including headings, body text and controls. The `md` alias maps to `text-base` and `--text-base`. Explicit pixel sizes stay fixed.

The [stylesheet](../../mp-frontend/src/styles.css) extends Tailwind's spacing scale for controls. Use `controlSizeClasses(size)` for all single-line controls, including buttons, inputs and select triggers. They share the same height, font size, padding, icon size and gap. Each size defaults to 5px of horizontal padding per side at the standard root size and keeps its own editable inset token. The default `md` is 32px tall with 16px text at the standard root size. For example, `md` uses `h-control-md`, `px-inset-md`, `gap-gutter-md` and `size-icon-md` for SVG icons. The [adapter](../../mp-frontend/src/ui/control-size.ts) reads rem values from the root theme and displays design pixels at 16px per rem.

Changes apply in both modes. The panel retains its own sizing. Selecting Large sizes reveals the four largest columns. Copy all includes a Tailwind `@theme` block. Reset sizes or reload the story to restore the stylesheet defaults. These experiments stay out of both server documents.

**Control primitives.** The [Primitives story](../../mp-frontend/src/ui/Primitives.stories.tsx) compares the Base UI controls in both themes. Size, text size, radius and border settings apply across the sample. Auto follows the control size or variant defaults. Open a column heading to change icons, actions, arrows or group segments. The Disabled switch disables all samples, including inline actions and group segments. The settings stay usable. Re-enabling the samples preserves their values. Copy exports the local options as JSON. These experiments stay in Storybook.

Preview blocks and order cards use the Tailwind `rounded-lg` radius (8px at the standard root size). The [appearance adapter](../../mp-frontend/src/ui/control-appearance.ts) supplies the following variants for standalone controls and group segments.

| Primitives | Variants |
| --- | --- |
| Button, Toggle, Pill and Badge | solid, outline, soft, subtle, ghost, link |
| Input, Monaco, Select, Combobox, multiple Combobox, Number, Textarea and the group frame | outline, soft, subtle, ghost, none |
| Checkbox, Radio and Switch | ghost, none |

The Base UI Toggle shares button sizing, adornments and loading behavior. Pressing a button keeps its hover colors by default. The Toggle's selected state persists until the next activation. Set `activeVariant` and `activeTone` independently. By default the selected state inherits the tone and uses soft, or solid when the resting variant is soft or subtle. This keeps the selection visible inside a shared frame. Focus preserves the resting fill and border of standalone primitives. Input, Monaco, Number, Textarea and editable comboboxes only show their hover fill while enabled and unfocused.

**Control colors.** The [button presets](../../mp-frontend/src/ui/button-preview.ts) supply the same Tailwind colors to buttons, toggles, tags and colored segments. The base shade is 500 in light mode and 400 in dark mode. Text and icons share a color. For soft and subtle the fill goes from 10% to 15% on hover. Subtle adds a 25% inset ring. Outline has a 50% ring and the same transparent to 10% fill as ghost. Solid changes the fill from 100% to 75% and link changes the text opacity by the same amount. Explicit theme overrides can still customize all three states separately.

Neutral surfaces use the text palette. The light and dark shades are 300 and 700 for control edges, 200 and 800 for menu edges, and 700 and 200 for neutral actions. Values retain the content color. Checkbox, radio and switch indicators use the accent by default. Solid lines use inset rings so changing variants preserves the content inset. Dashed and dotted lines use CSS borders. Color and shadow changes take 150ms and respect reduced motion.

[ControlGroup](../../mp-frontend/src/ui/ControlGroup.tsx) arranges controls in a row by default. Set `orientation="vertical"` to stack them. Nest groups to mix directions. Only the outer frame rounds the corners. The frame stays transparent, and each segment responds to hover independently. Ghost hides separators while reserving their space, including in nested groups. Set `growIndex` to the zero-based index of the flexible segment in a horizontal group. Disabling a group disables every segment and applies opacity once. Segments can mix control types, variants and tones. Grouped buttons default to the group tone. A choice segment following an unsupported row uses ghost.

Use `segmentBorders` for a horizontal field with individually outlined segments. At each join the following segment draws the edge. The previous segment clips its trailing stroke to avoid stacking translucent colors. Each button uses the same palette and opacity as its standalone counterpart. Only the first and last segments keep their outside corners. Nested groups keep the shared outer frame.

**Dropdown width.** [Select, Combobox](../../mp-frontend/src/ui/ChoiceControls.tsx) and multiple Combobox use the widest rendered option for automatic width. The [width adapter](../../mp-frontend/src/ui/ChoiceWidth.tsx) lets the browser measure all options in the active font, including custom labels. The arrow and padding keep their own space. Selecting a shorter option or filtering the list leaves neighboring controls in place. Horizontal segments use automatic width by default, except for the flexible segment. In these automatic segments a single Select or Combobox fits the longest option up to 100px including the arrow and padding. Longer values truncate in the trigger. The popup keeps its own width. Standalone controls, vertical segments and flexible segments fill the available space. Use `width="auto"` or `width="full"` to override the default. For a fixed width use a fixed-size Tailwind container with a full-width control. The open menu fits its items within the available viewport and keeps at least the trigger width.

[MonacoInput](../../mp-frontend/src/ui/MonacoInput.tsx) shares the input frame, adornments and single-line height. The editor and worker load locally on demand. Monaco reads the computed Tailwind font metrics for its pixel-based layout and draws its caret in the inherited text color. It grows and shrinks with visual lines, including soft wraps, Enter and pasted line breaks. Group segments stretch together to fit the tallest control. Plain text and expression tags each center one line in the selected control height. Wrapping adds the corresponding line height and preserves both outer insets. Enable `singleLine` to keep long text on one line, ignore Enter and convert pasted line breaks to spaces. Tab moves focus.

**Tags.** [Tag](../../mp-frontend/src/ui/Tag.tsx) supports two shapes. Pill uses `rounded-full` and Badge defaults to `rounded-md`. Both use `xs` by default (24px tall, 12px text and 12px icons). Prefer subtle (the default) and soft. Icons and side buttons follow the next smaller size down to `2xs`, unless `iconSize` is set. Inline tags align to the middle so avatar initials do not shift their position. The other button variants are available when needed. Tags also support a compact `2xs` step below the shared control scale. A tag can show a leading Base UI avatar, icons and independent actions on either side. The avatar falls back to initials sized relative to its diameter. Static tags use the default arrow cursor, including over a selected Combobox value. Passing `onClick` adds a keyboard-accessible Base UI button over the same frame. The side actions are sibling buttons, so activating one never triggers the tag. A disabled tag, enclosing control group or input frame disables all three actions, including keyboard activation. This also applies to tags in the start slot of Monaco.

The [Tags story](../../mp-frontend/src/ui/Tags.stories.tsx) compares both shapes across all Tailwind palettes. Options apply to both matrices. Select a row name to override its shade, badge radius or border. The state selector previews hover and press without pointer interaction. Clicks display the action below the tables. Copy exports the shared options and row overrides as JSON. The [examples below the matrices](../../mp-frontend/src/ui/TagExamples.tsx) show both primary variants in `md` controls. Use `startContent` to place a tag beside editable text in Input or Monaco. Use `renderItem` for non-interactive content in Select and Combobox options and selected values. Combobox shows the editable string while focused.

**Tiled CRM fields.** The [Fields story](../../mp-frontend/src/ui/Fields.stories.tsx) previews ordinary fields from the [field catalog](FIELD_VALUES_GO.md#factory-types) with local samples. Show types switches between example captions and catalog keys. Disabled dims each tile once and desaturates it. It disables editing, selection, file picking and collection actions while preserving draft values. Read-only results remain static in either mode. The preview includes collections, local file selection and read-only calculated, system and audit values. Rich text and the main image need separate presentations. Values stay in the story. It does not submit records, upload files or run server calculations.

[TiledField](../../mp-frontend/src/ui/TiledField.tsx) associates the caption with the primary control using Base UI Field. The caption and value share the medium horizontal inset. At the standard root size the tile is 310px wide with 5px margins and 5px horizontal padding, giving the control 300px. The tile can shrink on narrow screens. The compact caption sits above the control. The inset ring fades in on focus without shifting the value. The frame returns to ghost on exit. Set `outline="always"` for a persistent administrative outline. Read-only values use a term and definition without a tab stop.

The [multiple Combobox](../../mp-frontend/src/ui/MultiChoiceControl.tsx) renders selected values as removable badges. Base UI manages filtering, keyboard navigation and removal. Tags wrap within the control and the input keeps space for a query.

**Administrative expressions.** The [expression field](../../mp-frontend/src/ui/ExpressionField.tsx) combines Monaco, an insertion menu and an Fx toggle inside a permanent outline. Fx stays on in an expression definition. Hover and active Fx use teal. The [Fields samples](../../mp-frontend/src/ui/ExpressionSamples.tsx) use a local catalog including paths through two relations. Calculated results on a record remain read-only.

In a filter with Fx off, the [single-selection combobox](../../mp-frontend/src/ui/SubstitutionCombobox.tsx) displays the localized field path with dots and stores one technical operand such as `{owner.company.phone}`. The search button toggles the list. Relations open nested menus and only fields can be selected. Typing searches across levels and shows the path for each match. Place the submenu portals inside the combobox positioner so moving focus into a submenu keeps the list open.

With Fx on, Monaco and the insertion menu offer fields and functions. The host keeps the substitution and formula separately. Switching back to the combobox unmounts the editor while the filter retains its formula model, history, selection and caret. Unmounting the field releases the model.

Monaco keeps the original text, including technical keys, whitespace and incomplete input. The [display adapter](../../mp-frontend/src/ui/ExpressionView.tsx) lays out soft badges alongside plain text so the rendered widths determine wrapping. A recognized field or complete single-line function becomes a badge when the caret moves past it or the editor loses focus. A caret beside a badge leaves it folded, including between adjacent badges and when focus returns from Fx. Clicking the badge opens the original source at its end. Moving the caret into the badge from either side also opens it. A newly inserted closing delimiter stays editable until the caret moves or the editor loses focus. A selection or input method composition uses Monaco's text view.

With badges displayed, [line navigation](../../mp-frontend/src/ui/expression-layout.ts) uses the visible rows for Up, Down, Home and End. The end of one row and the beginning of the next can share a source offset. The visible caret stays on the chosen side of that wrap. Clicking between badges maps grapheme boundaries to Monaco’s UTF-16 offsets. Dragging across a badge label includes the complete source token in the selection.

With the caret beside a folded badge, `Ctrl+Left` and `Ctrl+Right` cross one badge in that direction. `Ctrl+Backspace` deletes the badge immediately to the left as one undoable edit, including all arguments of a folded function. Plain text, open source and selections retain Monaco's word commands.

Function names use their catalog category color. Parentheses use the same color for both ends of a pair and cycle through four colors by nesting depth. Quoted literals and field keys keep their text color. Both Monaco decorations and text between badges use the same source offsets and Tailwind palette. The [token reader](../../mp-frontend/src/ui/expression.ts) handles presentation only. The [Go expression contract](GO_METADATA.md#field-expression-programs) owns validation and calculation.

**Theme documents.** The [browser client](../../mp-frontend/src/theme.ts) reads the shared and personal documents together. The [format adapter](../../mp-frontend/src/ui/theme-settings.ts) translates version 1 values to the settings used by the order preview. The standalone preview keeps its local state and makes no requests. The client does not yet load a theme on sign-in.

Each key names one atomic value. A dot groups related names for readability. A color or paint is replaced as a unit. For example, a shared document can contain the following values.

```json
{
  "mode": "system",
  "typography.family": "Nunito Sans",
  "typography.ytlc": 520,
  "typography.body.weight": 400,
  "light.colors.surface": { "palette": "slate", "shade": "white" },
  "dark.buttons.solid.hover.fill": { "color": "current", "alpha": 90 }
}
```

A personal document containing only `{"mode":"dark"}` inherits every other setting. For each recognized key the adapter takes the first valid value from personal settings, shared settings and built-in defaults, in that order. The adapters accept known tokens and bounded numbers. Arbitrary CSS and class strings cannot be supplied by a document. The server has no per-key policy.

Use `editThemeValues` on the original layer to preserve unfamiliar keys when saving. Passing `undefined` removes a local key and restores inheritance. An empty document resets the layer. Use `themePreset` only for complete exports, since saving resolved values as personal preferences would mask future changes to shared defaults. Add compatible keys within the current format. An incompatible change requires a new format version and an explicit conversion. The client falls back to built-in settings and refuses writes for an unknown format. A revision conflict requires reloading the snapshot before reapplying edits.

The shared Tailwind theme loads Nunito Sans with the variable lowercase height axis (`YTLC`) for upright and italic text. The order preview can adjust this axis from 440 to 540 independently of weight. Reset restores the theme value of 520 and the default text block gap of `gap-y-3`. Only Nunito Sans exports the axis value.

### Libraries available to features

The following dependencies are installed. None of the widgets in this table is mounted on the landing page. The [package manifest](../../mp-frontend/package.json) records the exact direct versions, and the [pnpm lockfile](../../mp-frontend/pnpm-lock.yaml) pins their dependency tree.

| Area | Library and role |
| --- | --- |
| Interface | Base UI supplies accessible component primitives, Tabler Icons supplies React icons, and Motion handles animation. |
| Client state and forms | Zustand provides shared client state. React Hook Form manages form fields and submission. Its resolver connects Zod schemas to field validation. |
| Dates and phone numbers | React Datepicker provides the date control and date-fns handles date operations. React IMask supports input masks. React Phone Number Input provides the phone field and libphonenumber-js provides number parsing and validation. |
| Tables and layouts | TanStack Table models rows and columns. TanStack Virtual limits rendering to visible items. dnd-kit provides drag interactions, React Grid Layout arranges widgets, and React Resizable supplies resize handles. |
| Editors and collaboration | Tiptap provides rich text, with a collaboration extension for Yjs documents. Monaco Editor and its React wrapper support code editing. The client has no collaboration transport or persistence service. |
| Charts and diagrams | Recharts draws charts. React Flow displays node-and-edge diagrams and Dagre computes directed graph layouts. |
| Scheduling | FullCalendar Premium is available through the React and Scheduler packages. No calendar or license key is configured. Consult the [FullCalendar license terms](https://fullcalendar.io/license) when integrating a calendar. |

### Component development and verification

[Storybook](../../mp-frontend/.storybook/preview.tsx) renders component stories with the shared stylesheet and an English Lingui provider. [Vitest](../../mp-frontend/vitest.config.ts) and React Testing Library exercise the landing page and locale selection in Happy DOM. [Playwright](../../mp-frontend/playwright.config.ts) exercises the entry decision, sign-in and return navigation in Chromium with controlled IAM responses. It can start a standalone Vite process or target an existing Compose origin to include Caddy in the check. See the [frontend guide](../../mp-frontend/README.md#checks) for commands.

## Python/Vue release client

The [client entry point](../../app/client/src/bootstrap/main.ts) mounts Vue with Vue Router, Pinia, TanStack Vue Query and Nuxt UI. The [runtime composition root](../../app/client/src/bootstrap/runtime.ts) constructs the HTTP client, session coordinator and domain adapters. Components receive typed ports through Vue injection. Core modules provide cross-feature behavior and platform modules assemble domain workspaces and settings.

Vue Query owns remote data and its cancellation, retry and invalidation policy. Pinia owns selected UI state, and feature composables own transient editing state. The session coordinator retires old request epochs and closes live subscriptions on expiry, keeping responses and saved drafts tied to the correct session.

The [deployed-client check](../../app/client/src/core/ui/use-client-update.ts) shares one Vue Query observer per application runtime. It polls while the page is visible and connected. The application keeps a confirmed update prompt through session cache clearing, and its reload action uses the draft unload guard. [Revision stamping](../../app/client/build/client-revision.ts) runs in production builds and in Vite development sessions with hot module replacement disabled. When hot module replacement is enabled, Vite owns page updates and reloads.

Extend an existing port and its typed adapter when adding behavior that spans features. Route composition and guards are described in [navigation](NAVIGATION.md), and invalidation in [live updates](LIVE_UPDATES.md).

### Static architecture checks

`pnpm --dir app architecture:check` checks TypeScript and Vue sources in `app/client/src` and `app/modules`, including both SFC script blocks. The client CI static checks run this command. The Node contract fixtures exercise allowed and forbidden imports through the checker.

- Vite resolves imports with the client configuration and its plugins. Type-only imports can also resolve through the client TypeScript configuration. Plugin-generated imports must resolve and load successfully. File targets must exist inside the app workspace. For symlinked files, the checker applies layer rules to the original and real paths and uses the real path as the cycle graph identity.
- File dependencies follow the core, platform and optional-module boundaries. Client code cannot import server implementations. Generic core cannot import platform or optional modules. Platform areas cannot import other platform areas or optional modules, and optional modules cannot import platform areas. Imports into another optional module use its `client/public.ts` entry point. These rules also apply to type-only dependencies.
- Graphlib rejects cycles between checked source files through runtime imports, re-exports and dynamic imports with static specifiers. An `import type` or `export type` declaration still follows the layer rules and contributes no runtime edge.
- Separate source and package rules reserve Pinia for shell state and bootstrap, reject legacy React, NestJS and core contract imports, and require known Tabler icon identifiers. The checker also rejects invalid SFCs, raw HTML directives, type or lint bypass directives, explicit `any`, and direct `eval` or `Function` calls and construction.
