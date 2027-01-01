# UI components

This **design reference** describes how to compose CRM screens. The [React runtime](CLIENT_RUNTIME.md) distinguishes mounted screens, component examples and available adapters. The [authentication form](../../mp-frontend/src/AuthForm.tsx) already uses tiled CRM fields, shared controls and field diagnostics. The record views, workspace and administrative examples in Storybook are separate from the application's routes.

Use the [published editor schema](FIELD_VALUES_GO.md#browser-editor) to decide which fields, operations and constraints a user can access. The [field type catalog](FIELD_VALUES_GO.md#factory-types) defines submitted values. The [layout contract](GO_METADATA.md#editor-layouts) describes how to request a projection. Keep presentation decisions separate from these server contracts.

- [Where fields appear](#where-fields-appear)
- [Field states, labels and actions](#field-states-labels-and-actions)
- [Text and contact fields](#text-and-contact-fields)
- [Numbers, Boolean and time](#numbers-boolean-and-time)
- [Arrays and options](#arrays-and-options)
- [Relations](#relations)
- [Documents and media](#documents-and-media)
- [Generated and calculated fields](#generated-and-calculated-fields)
- [Expression fields](#expression-fields)
- [Field configuration and specialized forms](#field-configuration-and-specialized-forms)
- [Local icons](#local-icons) and [pointer drag](#pointer-drag)
- [Page messages](#page-messages)

## Where fields appear

A [CRM field](../../GLOSSARY.md#поля-в-интерфейсе) combines its caption, help, state and value with the appropriate control. In design discussions, `GroupField`, `GroupInput` and `GroupButton` mean [grouped controls](CLIENT_RUNTIME.md#control-colors-and-grouping) inside one field. A [layout group](LAYOUTS.md) arranges multiple fields.

Choose the [layout and editing policy](CLIENT_RUNTIME.md#crm-fields) independently. Card fields own an edit session. All other forms use administrative fields, which leave submission to the enclosing form. Follow [choice control presentation and button sizing](CLIENT_RUNTIME.md#control-primitives) for checkboxes, radio buttons, switches and actions.

| Surface | Intended placement and behavior |
| --- | --- |
| Record and task cards | Compact values in headings, sections or rows. Clicking an editable value activates its editor in place. |
| Creation, quick creation and bulk edits | A compact form keeps pending inputs together until submission. In a bulk edit distinguish untouched fields from an explicit clear. |
| Tables and related sections | Keep the cell dimensions stable when entering edit mode. Let long text and documents expand in a separate editor. Scrolling a row out of view must preserve its draft. |
| [Boards, calendars and summaries](GO_PRESENTATION.md) | Project the authorized display value. Opening a record or moving a card requires the corresponding operation. |
| Settings and rule editors | Use the regular control size and the applicable type, options and operand constraints. Preserve separate literal and expression drafts. |
| [Workflow actions](GO_WORKFLOWS.md#discover-and-invoke-actions) | Show only the declared inputs of the selected action. Retain the current values when submission fails. |

### Which types a surface can offer

- Offer only types supported by the published field, query operator or action. A filter may accept a text fragment where a record requires a complete address.
- Use the displayed relation endpoint and its permitted targets to choose single, multiple or polymorphic controls.
- Offer files, images and documents only through the supported upload, read and editing operations.
- Render identifiers, audit attributes and computed results from the authorized projection. Never send these server-owned values back as ordinary edits.

## Field states, labels and actions

| State or placement | Interaction and appearance |
| --- | --- |
| Editable card value at rest | Leave ordinary inputs and choices unframed. A tiled field shows a thin underline on hover. Enter editing through the control. Follow the specific [link behavior](#relations) for a filled reference. |
| Editing | A [tiled entry](CLIENT_RUNTIME.md#crm-fields) uses one focus underline across all segments or collection rows. A linear entry uses a rounded frame. Keep one edit active across all controls and their popups. Commit a valid edit on Enter or when focus leaves the field. Escape cancels. Allow editors and open pickers to handle their own keys first. |
| Read-only or disabled | Every read-only field type uses a static value with no ghost state, hover fill, hover border or edit caret. Keep authorized navigation, viewing and copying actions independently accessible. Dim disabled controls and disable their actions. |
| Required, visible and editable | Follow the [evaluated rules](FIELD_VALUES_GO.md#field-state-on-the-form). A setting that hides a placement can leave an authorized value available to a rule. A [hidden field](GO_METADATA.md#hidden-record-fields) or denied value must stay out of the projection. |
| Label | Give every control an accessible name. A floating caption stays associated with its input. It starts raised for a loaded value without animation. It rises on focus and stays raised for values, autofill and visible prefixes or masks. Keep linear captions beside the value. Use the [shared field hint](CLIENT_RUNTIME.md#field-actions) at the far end of a tile caption or immediately after the label in a linear row. Reserve text selection for editable inputs and editors. |
| Incomplete or invalid | Preserve the text, incomplete row or time segment. Mark invalid input with `aria-invalid` and link the reason to the affected control. Keep the error understandable without color. |
| Keyboard focus | A single underline indicates focus on tiled inputs, choices and Monaco fields. A linear field uses its focus frame. Independent editors delegate focus to the nearest control frame. Adjacent actions retain independent indicators. Buttons, checkboxes, switches and radio buttons need their own keyboard indication. |

For a create-only value, allow changes while editing a creation draft. After the first successful save, use the returned permissions. A [protected field](ACL.md#protected-field-values) that the user can read uses its ordinary editor and receives only the operations allowed by the schema.

### Action placement

| Action | Position and behavior |
| --- | --- |
| Copy a value | Offer a trailing action in card view mode when a copyable value is present. Reveal it on hover or focus, including for static values. Place it inside the text or choice control. In text and contact collections, copy the individual row. Rich text uses native selection and copying. Checklists omit the copy action. |
| Copy a title | Place one neutral icon button immediately after the title. Confirm a successful clipboard write with a check mark and a tooltip. Preserve focus and the editing mode. |
| Open, call, email or clear | Use trailing controls with localized names. Only offer safe destinations. Offer the ghost clear action on editable text. Keep rich text free of a clear action. Validate required values before submitting. |
| Remove an item | Use the tag's removal action or a separate row button. Preserve all remaining values and pending edits. |
| Reference actions | Open the target through its label or tag where permitted. An optional card link has a trailing clear action inside the value and a separate Search button. Omit copying. |
| Expression mode | Place the Fx toggle last. Preserve its pressed state on blur and keep keyboard focus distinct. |
| Save feedback | Keep the submitted value visible without interrupting editing. Report failures and preserve newer input. Follow the [card editing lifecycle](RECORD_CARDS.md#editing-and-leaving). |

On cards, keep value prefixes joined and use separate ghost buttons to the right for list, picker and row actions. Follow the [control grouping rules](CLIENT_RUNTIME.md#crm-fields) for both layouts. Join adjacent segments with only the outer corners rounded, including nested groups. Allocate the remaining width to the value. Keep single-line icon actions square except for [ellipsis buttons](#local-icons) and stretch adjoining segments to the height of a wrapping group. Apply invalid state to the whole control. Show card actions on hover of the relevant control or row and keep them visible during editing. Retain active toggles and configured tag actions in view mode.

## Text and contact fields

| Field | Reading and editing |
| --- | --- |
| `short_text` | Use one line or heading typography for a title. Suggestions can assist entry while preserving free text. |
| `long_text` | Preserve line breaks. Expand a compact value in place where space permits. Keep multiline editing available from a table. |
| `url` | Keep unfinished input editable. Enable navigation only for an accepted HTTP or HTTPS address. |
| `email` | Retain the draft on an invalid paste. A complete address can expose a mail action. |
| `phone` | Group the subscriber number with a country and calling code selector. Format as the user types. A typed or pasted international number should update the selected country when it can be identified. |
| `contact` | Group kind, value and label. Apply the corresponding phone, email or URL behavior to the value. Keep the [contact attributes](FIELD_VALUES_GO.md#contacts-and-shared-choices) together. |

Use the phone library's country data and formatting rules. Preserve national digits when changing the selected country and keep partial international input editable. Do not insert example numbers or placeholders. For submission use the normalized international number required by the [phone codec](FIELD_VALUES_GO.md#international-phone-numbers). Leave incomplete input in the editor.

A filled linear control fits its value and actions up to the available width. Use the shared empty width for ordinary controls and reserve the mask width for dates. Keep one caption width across the group. Multiline and vertical collections need a tiled placement.

## Numbers, Boolean and time

| Field | Reading and editing |
| --- | --- |
| `integer` | Show a localized whole number. Use text input with a numeric keyboard hint and validate integral syntax and the published bounds. |
| `decimal` | Keep a text draft for exact values, including a pending minus sign, decimal separator and trailing zeros. Localize the displayed number. |
| `currency` | Keep the amount and currency code together. Group digits for display and preserve precision during paste, insertion and replacement. |
| `boolean` | Use a switch, checkbox or localized choice. When a distinct empty value is permitted, offer an explicit clear action. |
| `date` | Show a date without a timezone. Allow locale-ordered date entry and calendar selection. Distinguish partial input from clearing the date. |
| `datetime` | Show date and time in the selected display zone. Account for ambiguous or nonexistent local times before sending an instant. |
| `duration` | Edit days and time together. Validate the entire duration after conversion to whole seconds. A whole-day placement can show just days. |

Avoid numeric steppers. Preserve paste, selection replacement and input-method composition. Keep empty or invalid input distinct from zero. Follow the [numeric contract](FIELD_VALUES_GO.md#numbers-and-operations) for exact arithmetic and wire values.

For a [task schedule](GO_TASKS.md), keep related start, end and duration controls together. Show the all-day setting beside optional times. Keep the deadline and reminders distinct. An allowed open end is an explicit null. An unfinished end needs correction. Preserve precision when a user opens and closes an unchanged picker. A schedule popover can use 480 px where space permits, shrinking to fit its container.

## Arrays and options

- `string_array` uses separate rows. Keep one addition row below saved items. Add or Enter accepts a new item. Removing an item removes its entire row.
- `multi_url`, `multi_email`, `multi_phone` and `multi_contact` reuse the corresponding scalar editors. Keep per-value actions and errors attached to the right item even if the user reorders the list while waiting for a response.
- `enum` shows a localized label for a stable key. A badge can carry its icon and color. Choose a simple control for a short fixed list and searchable selection for a larger catalog.
- `multi_enum` uses removable tags in a combobox. Keep already selected values visible as more results load. Preserve historical labels for inactive options and follow [available option rules](FIELD_VALUES_GO.md#available-options) for new choices.

Keep the remove action visible on removable tags. A tile may wrap selected tags, but an empty input line should disappear after editing. Linear groups scroll tags horizontally. Keep an unfinished addition separate from the accepted items. Preserve item order where the type is ordered. Show any item-count error on the collection and a value-specific issue on its item.

## Relations

Use the [relation response](RECORDS.md#relation-labels-and-navigation) for each displayed value. A title can be visible even when the target is closed. When `canOpen` is false show plain text and any [authorized avatar](GO_IMAGES.md#avatars-on-closed-relations). Omit target navigation and do not request the original image, a cover or additional fields from that card. A multi-relation can mix open and closed targets. Evaluate each member independently.

- A single `relation` selects one target. A `parent` adds a target-object selector. Lock the type when filled. Keep the object key and identity together, since IDs can repeat across objects. A filled single tag leaves its own clear action when permitted and hides Search until cleared.
- A `relation_many` or `parent_many` value can use rows with one shared Search button or a combobox with tags. In the tag layout use the target's color and omit the type selector. A related table would be a separate presentation.
- Place the avatar before the title. Use initials and consistent fallback colors when a photo is missing. Respect the permissions on the source field, the [file grant](ACL.md#file-and-administration-permissions) and the image response.
- Focus on an empty combobox opens suggestions. Search replaces suggestions with a [modal picker](../../mp-frontend/src/ui/RelationPicker.tsx) anchored to the button. Apply commits the proposed choice. Dismissal discards only the modal selection, preserving a prior explicit clear. Offer creation only where permitted.
- For a partial membership list submit an [atomic delta](RECORDS.md#atomic-membership-edits). Unseen members must survive the edit. A rejected change retains the proposed selection for correction.

## Documents and media

| Field | Reading and editing |
| --- | --- |
| `rich_text` | Render the [versioned document](FIELD_VALUES_GO.md#versioned-documents) using its supported nodes and marks. Keep the field surface unchanged on hover and leave the document free of controls in view mode. Show formatting and [block movement](CLIENT_RUNTIME.md#crm-fields) only while editing. Explain any lossy conversion before replacing content. |
| `image` | Respect the field's avatar or cover role. Use the prepared size requested for the placement, retain the original only where access allows it and surface [image validation failures](GO_IMAGES.md#limits-and-failure-handling) on the field. |
| `attachments` | Show the authorized file entries with download and removal actions where permitted. Keep pending uploads and errors visible. Attach the returned file identities through the [record operation](GO_ATTACHMENTS.md#stage-a-file). |

The [Storybook field examples](../../mp-frontend/src/ui/Fields.stories.tsx) use local files and images. The [card browser](../../mp-frontend/src/workspace/Activity.tsx) renders expandable field folders followed by related-record folders. Load each [tree level](GO_ATTACHMENTS.md#expand-the-attachment-tree) on demand. Honor returned limits and access decisions at every step.

## Generated and calculated fields

Display [generated values](GO_GENERATED_VALUES.md) from the server's saved record or draft preview. A UUID generator can offer versions 1, 4 and 7. An automatic number can preview its formatting and configured sequence. A visual example does not reserve a real identifier.

| Type | Authoring and display |
| --- | --- |
| `expression` | Use the shared expression editor and show the inferred result. |
| `lookup` | Choose the permitted relationship path, terminal field and supported storage or capture mode. |
| `rollup` | Choose a collection path and compatible aggregation. Offer only the operations supported by the result type. |

Render results through their own type and [read policy](CALCULATIONS.md#reading-from-either-api). On accepted changes refresh any [private draft results](CALCULATIONS.md#private-draft-results). An ordinary field with an enabled formula displays the calculated value using the declared field type. Honour the schema's create and update flags. Follow the [computed field contract](CALCULATIONS.md#computed-fields-in-go).

## Expression fields

- Use the [administrative expression editor](../../mp-frontend/src/ui/ExpressionField.tsx) for definitions and substitutions. Expression definitions keep Fx active. Filters can switch between a field-path combobox and the Monaco editor. Render recognized source references as compact tokens.
- Keep source spelling, whitespace, delimiters, escaping and incomplete input. Support range selection, input composition, paste, undo, redo and atomic deletion around tokens.
- Offer completion at the caret and a separate searchable source tree. Return focus and insert at the saved selection. Each consumer declares its allowed sources and result types.
- Keep literal and expression drafts independently. Save the original source and its binding or version envelope. Preserve exact decimal text.
- Follow the [template grammar](CALCULATIONS.md#expression-templates) and [filter semantics](QUERY_FILTERS_GO.md#editor-expressions-and-text-templates) for inferred results, null values and error handling.

## Field configuration and specialized forms

### Administration

Use a preferred width of 320 px for ordinary settings fields and 640 px for a two-column form. Include all action segments in that width. Wrap paired fields when they no longer fit. Let searchable menus follow the full control width. Use borderless grids of selects for card opening and role permissions. Keep table semantics with headers above the controls and wide permission matrices independently scrollable. In standalone rounded selects, inset the leading text by half the control height. A workflow canvas can fill the available space.

Use one header for option keys, labels and previews. Keys and values use the shared underlined text field with a hidden caption and an accessible name. Each row has a reorder handle, color and icon selection, a stable key, localized label, preview, settings and a removal or deactivation action. Keep the handle accessible by keyboard and touch. Add new options in the bottom row. Deactivating a published option must preserve its identity in previous selections.

### Condition operands

Choose operand controls from the [operator contract](QUERY_FILTERS_GO.md#operators-and-operands) and [field rules](FIELD_VALUES_GO.md#dynamic-rules). Equality against an enum uses its keys. Membership operators may need a collection, while a relation predicate can take a single reference. Empty-value tests take no operand. Offer an expression only where its type and sources are supported. An incomplete search fragment can be valid even when it would fail record input validation.

### Specialized forms

- **Working hours.** Open [resource hours](GO_RESOURCES.md#configuration) from a compact summary. Keep weekday selections, intervals and validation errors together.
- **Workflow inputs.** Preserve values when [a human task](GO_WORKFLOWS.md#triggers-and-human-work) is rejected. Recheck the active operation and permissions before retrying.
- **Unknown types.** Preserve the authorized value and provide a safe read-only fallback. Avoid writing a guessed value. Add a field family through the shared controls and test its consumers.

Verify each new control on its ordinary surfaces with keyboard, pointer, narrow layouts, immutable values, incomplete drafts and failed saves. See [UI testing](../TESTING.md#user-interface-testing).

## Local icons

Use [Maia dropdowns](../../mp-frontend/src/components/ui/dropdown-menu.tsx) for action menus, including both levels of the visible field picker. Single-line commands, submenu triggers, checkboxes, radio options and field toggles share a 32 px row and 12 px horizontal padding. Wrapped labels can grow. Both picker levels keep their own search and scrolling inside the opaque menu surface.

Light mode gives the shared tab, theme and language tracks a darker fill around the active item. The [tab strip](CLIENT_RUNTIME.md#crm-fields) has a separate circular menu button. [Table row actions](TABLES.md#row-actions) expand from a floating button. In dark mode both circular buttons use the menu surface color at rest and the lighter muted fill on hover. In light mode the tab menu button changes from the secondary fill to the menu surface on hover. Use [MoreButton](../../mp-frontend/src/ui/MoreButton.tsx) for other ellipsis actions. On rows that change background on hover, use the ghost trigger so the row highlight shows through until the pointer reaches the button. Keep the floating table button, headers and static actions on their own surfaces. Use the 32 px circular trigger, or its 28 px compact variant inside menu rows and narrow layout controls. Keep menu entries 32 px high. Give each trigger a localized accessible name that identifies the menu or action.

Use `ellipsis` on [ActionMenu](../../mp-frontend/src/ui/ActionMenu.tsx) or `expandFrom` on the dropdown content for custom menus. Base UI positions the [floating surface](../../mp-frontend/src/components/ui/menu-expansion.tsx) over the fixed trigger and flips it when necessary. The [animation](../../mp-frontend/src/ui/menus.css) grows a circle to the Maia menu diameter, turns vertical dots 270° or horizontal dots 180° counterclockwise for leftward expansion and clockwise for rightward expansion, then spreads and fades them as the menu widens. The nearest command appears first. Submenus wait for pointer movement to avoid opening as the menu expands under a stationary pointer. On dismissal the menu stops accepting input, folds back and settles with a small bounce. Keep lazy commands mounted until the exit completes. Reduced motion skips both animations.

A context menu is a compact list of commands for its target. Use [menuRow](../../mp-frontend/src/components/ui/dropdown-menu.tsx) for 15 px text in menus and submenus. The trigger size can vary independently. Use menu items for actions, checkable items for toggles, and submenus for related choices. Keep forms, steppers and settings panels out of the menu. A command that needs a separate choice can open a focused picker or dialog. A drag grip moves its target and never doubles as a menu trigger.

Use the local Tabler React icon package listed in the [client manifest](../../mp-frontend/package.json). Supply localized accessible names for icon-only actions. Decorative glyphs should not repeat a label to assistive technology. Resolve a stored icon key through the supported catalog and use a safe fallback for an unknown key.

The [color and icon field](../../mp-frontend/src/ui/ColorIconField.tsx) groups two independent buttons. Set `only` to `icon` or `color` when only one field is editable. `IconPickerButton` exposes its searchable virtual grid through a caller-supplied trigger such as a sidebar folder icon. Clearing a folder icon restores the default folder glyph. The [catalog color menu](../../mp-frontend/src/ui/CatalogColorMenu.tsx) supplies the same palette and selected indicator for tag and folder submenus. For a color-only action, `ColorPicker` opens the same [full palette](../../mp-frontend/src/ui/catalog-colors.ts) from a caller-provided trigger. [Board headers](RECORD_VIEWS.md#object-view-defaults) use the dot to the left of an editable option name. The standard [Maia palette](../../mp-frontend/src/ui/order-theme.ts) lists Neutral followed by the 17 chromatic palettes in alphabetical order. Existing Primary, Secondary and custom hex colors still render. The pair uses the shared [end segment geometry](CLIENT_RUNTIME.md#control-primitives). The wide preview adds one button height to the color segment. A standalone control remains square. It paints the selected theme role or chromatic Tailwind palette at shade 500 with the subtle variant. The color button uses the same filled square as the menu. The [Storybook comparison](../../mp-frontend/src/ui/ColorIconField.stories.tsx) also shows the selected glyph, a small filled circle and a blank color button paired with a tinted icon button. Both menus prefer the lower start corner of the trigger and flip to fit. The searchable Tabler grid virtualizes visible rows, with an empty first choice to clear the icon. Editors with a restricted vocabulary, such as [workflow buttons](GO_WORKFLOWS.md#editing-and-running-in-the-browser), can supply localized color and icon choices. The same selectors then display only supported swatches and glyphs. The icon search accepts their labels or stored keys. [CatalogIcon](../../mp-frontend/src/ui/CatalogIcon.tsx) resolves names through Tabler’s lazy loader. The [Vite plugin](../../mp-frontend/src/tabler-icons.ts) groups adjacent glyphs into chunks to bound requests when scrolling. Unknown names and failed chunk loads use a fallback.

## Settings dialogs

[SettingsDialog](../../mp-frontend/src/ui/SettingsDialog.tsx) builds on the [shared modal](CLIENT_RUNTIME.md#tags-and-modal-windows). Its visible heading names the dialog. Regular and wide panels reserve four or six 160 px units for content. Only the Maia dialog adds the outer 24 px inset on each side. Both fit the viewport. A `fullScreen` form fills the viewport and places a Back button to the left of the heading. Back and Escape ask before discarding changes. The form registers its draft with the workspace to handle browser history. Only the body scrolls. Pass primary commands in `actions` or render `SettingsDialogActions` from the nested editor that owns validation. The latter targets the nearest footer and renders in place on a standalone page.

Mount the dialog for one draft. The caller owns validation, explicit submission and the decision to close after success. Set `dirty` for edits, including incomplete values. For local immutable state, `useDialogChanges` compares values with the mounted draft by identity. Keep query projections and preview state out of that comparison. A changed form stays open on Escape or outside clicks. Pass `explicit` for sensitive one-time results and operations requiring a deliberate decision. During `busy` the dialog disables controls, guards against dismissal and retains the mounted inputs. A dirty, busy or explicit dialog requests the browser's unload warning and registers with [workspace navigation](CLIENT_RUNTIME.md#leaving-autosaved-settings). Back and Forward leave the dialog open. Closing it does not replay the cancelled navigation.

For a form with an ordinary Save or Apply action, pass that command as `onSave` and its validation state as `saveDisabled`. On explicit close, `ChangesDialog` asks “Save changes?” Yes runs the same command and leaves the form open on failure. No closes it without saving. Escape returns to editing. Leave out `onSave` for a revision conflict or an operation that needs its own explicit command, such as issuing a key. In that case “Discard changes?” asks for confirmation before dropping the draft. A form's `onSubmit` alone never authorizes a save on close.

[MessageDialog](../../mp-frontend/src/ui/feedback/Feedback.tsx) uses the [Maia alert dialog](../../mp-frontend/src/components/ui/alert-dialog.tsx) for confirmations, including its destructive action for deletion. It focuses the confirmation panel on open so Enter cannot run an action by accident. An asynchronous confirmation can use `busy` and `error` to keep the selected target available for a retry.

The [catalog dialog](../../mp-frontend/src/ui/CatalogDialog.tsx) uses the regular panel. Two equal columns collapse on narrow screens. The [Storybook example](../../mp-frontend/src/ui/CatalogDialog.stories.tsx) mounts a portal inside the preview theme before opening the dialog so the panel and popovers inherit the current palette.

The [object and field stories](../../mp-frontend/src/workspace/Builder.stories.tsx) render the same components as the manager. Settings use three nominal 320 px columns in a 960 px workspace. The combined color and icon control stays within its column. The 640 px field dialog places key and name together, then type at half width and a full-width multiline description. [FieldBasics](../../mp-frontend/src/workspace/BuilderParameters.tsx) owns the order of common controls for both new and published fields. Requiredness and privacy precede visibility and feed participation, followed by editing, the default and automatic calculation where supported. Switching types keeps compatible common settings and drops incompatible value constraints. Controls specific to the field type follow this block.

The [relation dialog](../../mp-frontend/src/workspace/BuilderRelationDialog.tsx) uses the wide field dialog frame. The 960 px grid shares its width equally across three tracks with the usual 10 px gaps. Each [endpoint](../../mp-frontend/src/workspace/BuilderRelationSide.tsx) stacks the field key, name, cascade switch and applicable table placement. The creation switch identifies the opposite field by name and key. Below the three-column breakpoint the selector comes first, followed by the current object and the target. See [relation authoring](GO_METADATA.md#relation-authoring-in-react) for the available controls and publication rules.

The field and catalog dialogs share `CatalogChoices`. The field supplies the catalog selector next to Appearance. The compact header, sortable rows and empty entry row use the same grid. Column headings remain visible while scrolling and inputs have accessible names without placeholders. The entry row sits outside the sortable list. Enter or the plus button adds a validated option to the local draft and resets that row. Saving while an entry is unfinished is disabled to avoid silently losing input.

The [record list](../../mp-frontend/src/ui/records/RecordList.tsx) allows dragging from free space and the locked key. The hover grip reserves no extra space when it appears. Editable controls retain their pointer actions. Keyboard moves use the same list order. Only Save publishes the new order and choices through the [workspace adapter](../../mp-frontend/src/workspace/BuilderOptions.tsx), which handles revision conflicts and the two [catalog storage contracts](FIELD_VALUES_GO.md#contacts-and-shared-choices).

The [catalog model](../../mp-frontend/src/ui/catalog-model.ts) keeps the base label and edits the translation for the interface locale. New entries use the supplied text for both. When English is missing for a Russian entry, the UI splits the key at case boundaries, underscores and hyphens and capitalizes the first word. The generated caption stays local until explicitly edited. Appearance uses plain text or the shared Tag component with badge and pill shapes in soft and subtle variants. The menu samples use four distinct hues for the lifetime of the dialog. Row previews use each option's actual color and optional icon and drop out when space is limited. Preview settings are never published.

## Pointer drag

For draggable sidebar entries in Tasks and the CRM layout editor, use `pointer` on hover. The [shared pointer sensor](../../mp-frontend/src/ui/GrabbingPointer.ts) keeps the pointer during a click and applies `grabbing` to the document only after drag activation. Other sortable surfaces can grab on press. Release, cancellation and window blur restore the ordinary cursor.

Use dnd-kit for sortable lists and draggable entries. Require an intentional drag before moving an item. Keep clicks and ordinary scrolling available. A click on a record title opens the card. Dragging the same title moves the row or card. Keep checkbox and editor interactions independent of dragging. Allow text selection inside editors. Show the prospective destination and keep the original position on cancellation. Provide a keyboard alternative and visible focus.

For [board moves](GO_PRESENTATION.md#kanban), use the authorized move operation and reconcile the accepted result. Preserve the previous state on a rejection and explain the failure. Keep dragging, resizing and ordinary activation separate.

## Page messages

Use the [shared feedback components](CLIENT_RUNTIME.md#record-views-and-feedback). Render actionable page errors through the floating alert layer. Use the message as the action when it opens the affected record. Use the themed notification host for transient messages and request persistence when explicit dismissal is needed. The host chooses the viewport position. Respect reduced motion.

Associate [validation issues](FIELD_VALUES_GO.md#validation-boundary) with the submitted field, attribute and collection item. The [caption indicator](CLIENT_RUNTIME.md#field-actions) shows an error first, then a warning, then help when no diagnostic remains. Pin the localized reason in a themed tooltip until resolved. Keep diagnostic text out of the layout so field heights stay stable. Preserve the user's input and keep a rejected dialog open. Closing a page message leaves the invalid state on the field until corrected. Treat access failures and unavailable services separately from input errors.

Follow the [editor validation sequence](CLIENT_RUNTIME.md#field-validation-contract-for-the-editor). Check on the first attempt to commit. After a failure, recheck corrections and their dependencies locally. Reserve server checks for submission. A failed request does not establish that a draft is valid.
