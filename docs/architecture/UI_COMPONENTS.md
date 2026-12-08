# UI components

This is the field design reference for MP CRM. Field layout, state and actions are described below. The type catalogue lists the control that the user interacts with for each field. Storage and validation belong to [fields](FIELDS.md), option availability to [options](OPTIONS.md), and link operations to [relations](RELATIONS.md).

- [Where fields appear](#where-fields-appear)
- [Field states, labels and actions](#field-states-labels-and-actions)
- [Text and contact fields](#text-and-contact-fields)
- [Numbers, Boolean and time](#numbers-boolean-and-time)
- [Arrays and options](#arrays-and-options)
- [Relations](#relations)
- [Documents and media](#documents-and-media)
- [Generated and calculated fields](#generated-and-calculated-fields)
- [Expression fields](#expression-fields)
- [Filter fields and dropdown menus](#filter-fields-and-dropdown-menus)
- [Field configuration and specialized forms](#field-configuration-and-specialized-forms)
- [Local icons](#local-icons) and [pointer drag](#pointer-drag)

## Where fields appear

Use the [registered control](../../app/client/src/core/fields/FieldControl.vue) for data entry, the [registered reader](../../app/client/src/core/fields/FieldValue.vue) for projected values and the [relation control](../../app/client/src/core/relations/views/RelationInput.vue) for references. The field registry resolves a computed field by its result type. Published metadata, the field handler, record permissions and the host operation determine which entries in the following table apply. [Scalar registrations](../../app/resources/client/fields/Core/registry.json) · [Server field capabilities](../../app/server/src/mp_crm/fields/catalogue.py) · [Derived field definitions](../../app/server/src/mp_crm/calculations/specs.py)

| Surface | Size | What supplies the control and when a value changes |
| --- | --- | --- |
| Record and task cards, including their headings, sections and compact placements | `sm` | [RecordField](../../app/client/src/core/records/views/RecordField.vue) and [RelationSection](../../app/client/src/core/relations/views/RelationSection.vue) bind the current record to an editing session. Losing focus commits a valid changed field in automatic mode. A menu belonging to that field counts as part of the session. A card in explicit edit mode keeps changes for its save command. |
| Creation, quick creation, bulk edit, pipeline transition inputs | `sm` | [RecordForm](../../app/client/src/core/forms/RecordForm.vue), [bulk edit](../../app/client/src/core/records/views/BulkEditDialog.vue) and the [transition dialog](../../app/client/src/core/pipelines/PipelineInputsDialog.vue) bind writable inputs to the operation's draft. Create, apply or transition submits the command. A preview or metadata refresh must retain entered input. |
| Table and mini-table cells, related sections and expanded related views | `sm` | [TableRecordField](../../app/client/src/core/records/views/TableRecordField.vue) selects a compact reader, an inline editor or a full editor according to field capabilities and placement. A capped preview retains the complete collection for expansion. Related views keep layout, selection and paging when opening their full view. |
| Kanban cards, calendars, history and aggregate summaries | User interface | These project field values through the corresponding formatter or reader. Host actions such as moving a card, opening a calendar entry or expanding history belong to the view. [Kanban](KANBAN.md) · [Calendar](CALENDAR.md) · [History values](../../app/client/src/core/collaboration/HistoryValue.vue) · [Aggregate summaries](../../app/client/src/core/presentation/AggregateSummary.vue) |
| Field defaults and calculation settings, pipeline effect authoring, workflow mappings and manual trigger configuration | `md` | The default editor binds a field descriptor and draft. A target-aware mapping uses that target's control, or the expression field when Fx is enabled. The author's save or publish command persists the definition. [Field defaults](../../app/client/src/platform/configuration/views/field-editor/FieldDefaultSettings.vue) · [Pipeline effects](../../app/client/src/platform/configuration/views/PipelineEffectsEditor.vue) · [Workflow record values](../../app/client/src/platform/automations/views/WorkflowRecordValue.vue) |
| Filters, field visibility/editability/requiredness, option availability, coloring, rollup and analytics predicates | `md` | The [condition value editor](../../app/client/src/core/filters/ConditionValue.vue) derives operand type and cardinality from the operator. Published capabilities determine which operators each consumer offers. See the [operand rules](#condition-operands). |
| Workflow user forms at execution time | `sm` | The [human form adapter](../../app/client/src/platform/automations/application/human-field.ts) maps text, numeric, Boolean, temporal, contact, option, array and reference input kinds to the same controls. Field metadata and validators belong to the published form. Its multi-column collection has a distinct [row editor](#specialized-forms). |

### Which types a surface can offer

| Field family | Boundaries on reuse |
| --- | --- |
| Text, numbers, Boolean, dates, duration, contacts, options and their arrays | These are available as record field kinds and as typed workflow user inputs. A form offers the subset declared by its schema. Legacy workflow `text`, `number` and `choice` map to long text, decimal input and enum selection respectively. The legacy number input still emits the numeric value expected by its form. |
| References | Record fields use their published relation endpoints. Workflow user inputs use the form's allowed target objects. Bulk edit accepts eligible single references. Its [patch-field selector](../../app/client/src/core/records/bulk-edit-fields.ts) excludes `relation_many`. A table's related-field projection displays the target field with the related record's visibility rules and read access. |
| Documents, images and files | Record controls support display and authorized editing. The ordinary filter catalogue exposes no value operators for `rich_text`, `image` or `attachments`. The workflow user-form palette does not include them. Existing image fields use their published metadata and renderer. The [field creation catalogue](../../app/server/src/mp_crm/core/metadata/editor_catalogue.py) omits image from the general scalar type menu. |
| Assigned identifiers and calculation results | UUID, number and calculated results can appear in creation previews, saved records, projections and eligible conditions. Author the generator, expression or path in the field configuration. System-assigned previews have no literal editor. Formula is offered only for field types supported by the [calculation catalogue](../../app/server/src/mp_crm/calculations/specs.py). |

## Field states, labels and actions

[FieldTheme](../../app/client/src/core/fields/FieldTheme.vue) sets Nuxt UI size, focus and error defaults through `UTheme`. A surface supplies its size to the complete control, including its action buttons and picker. The same surface keeps its field size across breakpoints. Start with the installed Nuxt UI component and its public props and slots. Apply local overrides for the specific behaviors below. The standard library theme owns borders, radii, colors and padding.

| State or placement | Interaction and appearance |
| --- | --- |
| Editable card value at rest | `ghost`. The first focus or click activates the same field. Types with a distinct reading format switch to the type's input with their current value and draft. |
| Editing, ordinary form input | `outline`. Native keyboard focus stays visible. Field padding and action segments stay inside the same allocated width in active and resting states. |
| Immutable scalar | `none` with the actual input or textarea disabled, normal text opacity, ordinary cursor and no caret or tab stop. Semantic read views may instead expose a link, badge, avatar, document or attachment. Open, download and copy remain separate actions when authorized. |
| Record visibility and editability | Requiredness, editability and visibility come from the evaluated field metadata and ACL. `read_only_after_create` can accept a creation draft. `api_only` has no editable UI. A computed result uses its readable projection. An absent permission supplies neither editable input nor hidden source data. |
| Label | `UFormField` owns the accessible name, required state and error. The usual layout is vertical. A 0.5U linear placement uses horizontal orientation and the same control. With a hidden label, the input still has an accessible name. |
| Invalid or incomplete input | Keep the user's text, including an incomplete row or time segment. Use the field's error color, `aria-invalid` and an associated error message. A compact placement can show that message in the field error tooltip. A row error points to the row that needs attention. A failed save retains the draft and the retry or conflict action. |
| Keyboard focus | Input, Textarea, Select and SelectMenu use the thin focus treatment on their base. InputMenu also responds to its internal focused input. InputTags, InputDate and InputTime respond to focused descendants. Button, Checkbox and Switch retain a visible keyboard outline. Merge local base classes with the [shared focus rules](../../app/client/src/core/fields/field-theme.ts) when customizing a component via `ui`. |

### Action placement

| Action | Position and behavior |
| --- | --- |
| Copy an ordinary scalar | In a vertical named field, `UFormField #hint` holds the tooltip and link button next to the label. For a linear or unlabeled scalar, use the value's trailing slot. On a collection row the button belongs to that row. Show copy only for a present copyable value. |
| Copy the record title | The heading has one separate button immediately to the right of the title field. Follow the Nuxt UI “With copy button” example with a neutral link button with a copy icon, a success check after a successful write, and a tooltip on the right. Activating it preserves the title's mode and value. |
| Open, call, email or clear a scalar | Internal trailing `UButton variant="link"` controls. A menu input uses its native clear action. Required values have no action to clear the last value. On a password input, trailing holds the show/hide toggle. |
| Remove a collection value | Native deletion for editable tags. A list row has a delete button as a separate `UFieldGroup` segment. Adding and removing a row act on one value and preserve the other rows and their drafts. |
| Reference actions | After the selected value, place open target, expanded selection, unlink (×) and then Fx when offered. Omit actions the context disallows. Whenever selection and × coexist, selection immediately precedes ×. References have no copy button. |
| Fx | Always the last segment, supplied via [FieldSegments](../../app/client/src/core/ui/FieldSegments.vue). The source picker, clear or other field actions precede it. Its pressed state survives blur and uses the accent on the icon and fill. The picker and Fx retain the value's neutral outline. The group uses the error outline when invalid. |
| Save feedback | The editing session exposes in-flight and successful saves. The field host can display status next to its label or use the control's loading state. Action buttons have localized accessible names. Copy, expand and navigation do not themselves write the value. |

`UFieldGroup` joins its children's edges. The value grows within the available width. Icon-only action segments are square in a single-line field. In a wrapping group the segments stretch vertically with the content. The group supplies placement only. Its children own the outline and joined corners. The invalid color applies to the whole segmented control, including Fx. A nested leading selector uses `FieldGroupReset` when needed to keep the outer group's edge rules from leaking into it.

## Text and contact fields

| Field | Resting and read-only presentation | Input, actions and variants |
| --- | --- | --- |
| `short_text` | Single-line text or the title typography in a record heading. A disabled scalar uses `UInput none`. | Free input uses `UInput`. Local or remote suggestions use `UInputMenu mode="autocomplete"`. Suggestions complete free text. Choosing one is optional. The title stays single-line. A password setting uses the native password input and an accessible visibility toggle. |
| `long_text` | Preserve newlines. A compact card placement can expand in place with `UCollapsible`. Expanding a table value opens its modal editor. | `UTextarea` with rows and autoresize appropriate to the placement. A title starts at one row and grows to two. With suggestions, a separate `USelectMenu` supplies text while the textarea retains its multiline draft. A disclosure retains the same editor so collapse cannot discard edits. |
| `url` | A safe URL can be followed using `ULink`. Text that cannot be opened remains readable. | `UInput type="url"`, trailing open and optional clear. Opening an external destination is independent of value editing. |
| `email` | A valid address can be used as a mail link. | `UInput type="email"`, trailing mail and optional clear. Pasting invalid text cannot silently concatenate two addresses into a different address. |
| `phone` | One formatted `UInput`, `ghost` at rest or disabled `none` for immutable text. In a linear card row the phone has a 220 px width, capped by the available column. Empty, filled, resting and editing states use this same width. | One `UInput type="tel"` owns the border. In edit mode its leading slot contains a searchable `USelectMenu variant="none"` for the calling code. The country menu and number share an active field. The typing mask comes from Maska and number recognition from libphonenumber-js. |

Empty single-line text, email, URL, suggestion and numeric inputs in linear card rows use the same preferred width as the phone. Filled text can size to its contents. The phone editor currently omits the handset action. To restore it, place a link-style phone icon in the trailing slot in view mode and use a validated, normalized international number for its `tel:` destination.

Phone formatting supports `national`, `international`, `compact`, `spaced` and `parentheses`. Changing country retains the national digits. International paste can supply a country, and an incomplete number remains editable. The settings distinguish an inherited field setting from the application's empty country choice. Display-format labels name formats without a country-specific sample number. [Phone input](../../app/client/src/core/fields/views/PhoneEditor.vue) · [Format settings](../../app/client/src/core/fields/views/PhoneFormatSettings.vue)

## Numbers, Boolean and time

| Field | Resting and read-only presentation | Input, actions and variants |
| --- | --- | --- |
| `integer` | Localized whole number in an ordinary formatted input or read view. | `UInput type="text" inputmode="numeric"`. The handler checks integral syntax and range. The current editable JSON number contract rejects values outside JavaScript's safe integer range. |
| `decimal` | Precision and display format come from field metadata. | `UInput type="text" inputmode="decimal"` with a string draft and the decimal codec. Keep a pending minus or decimal separator while the user is still typing. |
| `currency` | Formatted amount and configured currency. | The same decimal input with its currency symbol or code in the leading slot. Maska groups digit strings using locale separators. The draft keeps the sign, decimal point and trailing zeros, including when a digit is replaced in the middle. |
| `boolean` | Localized Yes/No, a checkbox or a switch according to the display setting. Immutable indicators disable interaction. | `UCheckbox` and `USwitch` are binary. A required or non-nullable select uses `USelect` with Yes/No. A nullable optional select uses `USelectMenu` with search disabled and native clear to null. |
| `date` | A single formatted calendar date in `UInput`. The configured absolute format or relative formatter controls the read view. | `UInputDate` uses compact locale-ordered day/month/year segments. `UCalendar` in the associated popover supports choosing a date. Explicit clear and partial typing have different draft states. |
| `datetime` | A formatted date and time in the active display timezone. All-day presentation omits the clock. | `UInputDate` with date and time segments. The picker offers date and clock controls, including `UInputTime`. All-day schedules expose the all-day checkbox and date input. Submission uses the temporal codec's timezone and DST checks. |
| `duration` | Read the entire elapsed duration, including days, in one formatted input. | A numeric days `UInput` and a 24-hour `UInputTime` with seconds share a group. Whole-day duration only shows days. Convert the two parts to total integral seconds and validate the **total**. |

Numeric inputs have no steppers. Filtering accommodates paste, replacement and IME. Empty and invalid drafts stay distinct from zero. The [numeric input adapter](../../app/client/src/core/fields/views/NumericInput.vue) uses Maska's string mask for money because number-mode conversion would round significant digits. It derives the canonical decimal from the formatted string, retaining its decimal separator. The field and server validators report invalid syntax, range or precision according to type. [Domain formats and temporal rules](FIELDS.md)

A schedule with explicit start and end uses `UInputDate range` and `UCalendar range` in the existing picker. A permitted open end is explicit null. A partially typed end blocks submission. In the task schedule popover, the date range and duration share the first row. All-day and the optional start/end times share the next. The deadline below reminders uses a single date-time editor with a calendar and clock. The popover is 480 px wide when space permits. The deadline takes 58% of its content width, with a preferred minimum of 240 px capped by the available space. Its padding and calendar button both open the picker. Opening, focusing or closing an unchanged value preserves its precision. [Schedule popover](../../app/client/src/core/records/views/TaskSchedulePopover.vue) · [Date editor](../../app/client/src/core/fields/views/DateEditor.vue)

## Arrays and options

| Field | Rows and immutable values | Tags and selection |
| --- | --- | --- |
| `string_array` | One text field per item and a separate addition row. Free-text suggestions can use the string's suggestion source. Static rows show their text. | `UInputTags` owns the items, wrapping, keyboard input and deletion. An optional adjacent catalogue selector appends a value. A repeated string is allowed when permitted by the handler. |
| `multi_url` | Each row has the scalar URL editor, navigation for a safe address, per-value copy if enabled, and a separate delete segment. Read views can render links. | `UInputTags` with URL validation for each value. Clicking an item's text opens a popover containing its scalar editor. |
| `multi_email` | Each row uses the email control with the corresponding mail, copy and remove actions. Read views can render mail links. | `UInputTags` retains each address as a separate value and validates it using the contact codec. Its item-text popover edits one address. |
| `multi_phone` | Each row reuses the single phone input and its calling-code control. Per-number actions remain scoped to that row. Immutable rows use the configured number format. | The mask attaches to `UInputTags` itself. Its leading country menu applies to the new draft. The item-text popover edits an existing number with the scalar phone input and that number's country. |
| `enum` | The label is localized. A pill presentation uses an option badge with its configured icon, description and color. The value is the stable key. | One `USelectMenu`. Fixed choices can omit search. Catalogue, remote and create-enabled sources offer search. Optional single select uses native clear. Creation is a service command and can return a field error. |
| `multi_enum` | Existing row presentation uses one `USelectMenu` per selected key plus an addition row, with delete per row. Static selected values retain their labels. | `UInputTags` owns the selected tags. A searchable list provides permitted keys. Other rows' keys are unavailable for a new selection. The current or historical key remains identifiable even when unavailable in a new search. |

An editable string, URL, email or phone tag can be reopened through its item-text popover. In an editable array, the native tag owns its background and delete button. Its item-text slot can open an editor without nesting a second badge. Read-only tag presentations use the same `UInputTags`, with editing and removal disabled. Safe navigation can use a link in the item-text slot. Row errors identify the element or pending addition. Ordering, repetitions, maximum count, item validation and the pending input survive a presentation change. In a bounded placement, a “More” action opens the complete collection when values actually lie beyond the preview. Rendering a prefix must never shorten the value sent to the server. [Array editor](../../app/client/src/core/fields/views/ArrayEditor.vue) · [Option selection and availability](OPTIONS.md)

## Relations

| Field | Resting and read-only presentation | Input, actions and variants |
| --- | --- | --- |
| `relation` | Show the authorized target title and its compact avatar when available. A read-only target may have a link or an open action. A read-only people list can use `UUser` and `UAvatar` for names and portraits. A missing target has no navigation action. | `UInputMenu` provides quick candidate search. The adjacent picker button opens expanded selection. Both states occupy the same available width. Actions use the [reference order](#action-placement). |
| `relation_many` | A tag placement wraps onto additional lines where the layout allows growth. A row placement shows separate references. A table placement keeps its configured columns. | Use `UInputTags` for editable and read-only tags. Nuxt UI owns their shape, spacing, text size and removal affordance. A reference can tint the native tag with its object color. Previously saved tag placements use the same native shape. A row uses the single-reference picker for that entry. A selected item stores the target identity independently of its displayed name. |

Reference avatars use the shared `UAvatar` renderer at `3xs` inside an `sm` field and `2xs` inside an `md` field. A missing photo shows initials on a tinted circular background. The shared title-based color stays consistent between the selected value and the candidate list. The avatar is a leading item in the value segment, so opening the picker keeps the group's width and outer corners. [Image renderer](../../app/client/src/core/fields/views/ImageValue.vue)

Cardinality is relative to the displayed endpoint. A reverse one-to-many endpoint may be single even when the other side is a collection. A polymorphic field with more than one permitted object adds an object selector. A reverse endpoint with a fixed target needs only the target picker. Two records with the same title or the same ID in different objects remain distinct. A reference can be removed only when allowed by the field and the operation.

Focus and typing offer quick suggestions. The separate picker button opens a `UPopover` below the whole field, aligned to its start. `UCommandPalette` uses the authorized search and paging results. Opening expanded selection closes the quick list. A newly fetched search page must preserve earlier selections. Where creation is allowed, its own create command opens the record form and applies the selected reference through the relation operation. [Selection and persistence](RELATIONS.md)

In a card's related section, the action to expand the entire view belongs in the section header in **all three presentations** (tags, rows and table). The picker in the field changes membership. Expanding the section opens its full view. An unconstrained tag field grows as its items wrap. A bounded preview counts withheld records against the actual number displayed. A single visible record has no “Show one more” row. The full related view retains the configured table, card, kanban or calendar presentation. [Related section](../../app/client/src/core/relations/views/RelatedCardSection.vue)

CRM Dynamic Tags keep their catalogue, creation command and established add/search/select flow. They represent records in the CRM tag object. Array items, relation tags and expression atoms each have their own value semantics.

## Documents and media

| Field | Reading | Editing and actions |
| --- | --- | --- |
| `rich_text` | Read-only card control uses the same `UEditor` with editing disabled. Display-only projections use the static rich-text renderer. | `UEditor content-type="json"` with its toolbar, suggestion menu, drag handle and record-link support. The stored document is JSON. |
| `image` | Avatars use `UAvatar` with initials fallback. Covers use a `UChatAttachment` thumbnail or a vertical card for the large image. | Single `UFileUpload accept="image/*"`. An editing modal hosts Vue Advanced Cropper, its stencil and preview. The upload slot groups the visible replace, crop and remove buttons so a lone replace button retains both outer corners. The avatar uses a circle stencil and the cover uses a rectangle. Confirm applies the crop/resize workflow. Cancel retains the saved image. Original and generated variant file IDs remain distinct. |
| `attachments` | Show existing file identities through attachment entries, with permitted download actions. | `UFileUpload multiple variant="area" layout="list"` supplies the list and drop area. In compact mode its slot provides the choose-files action and a separate `UChatAttachment` list presents existing files. Saved files use their IDs even when names match. Progress, cancel and retry are distinct from removing a saved attachment. |

Task `descriptionMarkdown` is a string document. Its visual and read-only editors use Nuxt UI with Markdown support, task lists, markers and callouts. The [source view](../../app/client/src/core/fields/views/MarkdownSourceEditor.vue) uses CodeMirror for exact textual editing. Viewing a legacy document or switching modes does not save a normalized rewrite. [Markdown editor](../../app/client/src/core/fields/views/MarkdownEditor.vue) · [File access](FILES.md)

## Generated and calculated fields

| Field or mode | Configuration UI | Record values and actions |
| --- | --- | --- |
| `uuid` | `USelect` chooses generator version 1, 4 or 7. A fill action for existing records is a separate command. | Show the assigned value as immutable text with copy where permitted. The system record UUID comes from the record envelope and has its own identity. |
| `auto_number` | Prefix and suffix are text inputs. Start and digit width use the integer input. Show a read-only preview of the format. | Show the assigned string as immutable text. Generation settings apply to new allocations. Opening a creation draft reserves its number and UUID and repeated previews reuse those values. |
| `expression` | Author source and tag settings in the [expression field](#expression-fields). The result type is inferred. Recalculate-all is a separate explicit operation. | Show the calculated result through its result type. The stored result is independent of the reader, and source copies remain private. |
| `lookup` | Searchable `USelectMenu` for the relationship and its terminal field. A `USelect` chooses synchronize, copy once, or copy on relation change. An unavailable saved path stays visible without becoming a selectable new path. | Resolve the display and allowed edits from the result descriptor, published copy policy and field permissions. Changing a selector draft alone does not rewrite existing records. |
| `rollup` | Searchable relation/field path, `USelect` for count, distinct count, sum, average, minimum or maximum, and the shared condition editor for the terminal filter. | Display the aggregate through its result type. It can supply an Expression source. Conditions use that type's operands. Membership changes use the calculation dependency machinery. |
| Formula on a field | Author the versioned Formula in the same expression editor. Formula is a setting on a typed field. | Read the result through its declared field type. The published stage-duration Formula using `elapsedSeconds` retains its source, clock-driven evaluation and virtual storage. |

Generation and calculation have their own [reservation](FIELDS.md#generated-values), [job](JOBS.md#fill-generated-fields) and [evaluation](CALCULATIONS.md#consumers-and-compatibility) contracts. Opening an editor or switching its presentation must preserve those contracts.

## Expression fields

The [expression field](../../app/client/src/core/ui/ExpressionInput.vue) serves calculated-field and Formula authoring, filter and rule operands, and workflow mappings. It supplies `UEditor` with a plain-text schema and atomic inline Tiptap nodes. Text and the caret can sit between tags. Inline tags use the same Reka item primitives and Nuxt UI item theme as InputTags. They keep the library's rectangular shape and align with the surrounding text. Backspace and Delete remove a tag at the caret. The expression tag has no separate remove button. Ordinary value arrays use `UInputTags` with a text input after the selected items.

- **Appearance.** The adapter resolves the installed InputTags theme for the actual group, size, variant, error and color. It supplies the result to the editor and removes document prose spacing. A disabled source renders static text and the same InputTags items without contenteditable. The caret uses the foreground color in either color scheme.
- **Editing.** The document adapter maps source offsets to editor positions. It retains source spelling, whitespace, escapes, delimiters and incomplete input. Text selection, IME, undo/redo, paste, token dragging and atomic Backspace/Delete work across text and tokens. A token has no delete cross. Selecting it opens shared settings for its kind and allowed parameters. A nested formula uses the same expression field.
- **Finding a source.** `UEditorSuggestionMenu` completes the text at the active caret. The separate picker opens a searchable `UDropdownMenu` below the whole field. A group of functions or sources opens a separate submenu at each level. Search includes nested leaves and shows their full paths. Choosing a leaf restores focus and inserts at the saved selection. Each consumer supplies allowed sources, operations and result types.
- **Persistence.** The edit document is an internal representation. The value passed to the runtime is the original source with its version or binding envelope. Preserve both drafts when switching literal/Fx. In particular a decimal literal can contain significant digits and trailing zeros that would be lost through numeric conversion.
- **Result type.** A string tag outside a calculation block makes an Expression a template. A lone `{{ … }}` block retains the inferred scalar type. Arithmetic null, concatenation null and division errors follow the applicable published evaluation profile. See the [calculation contracts](CALCULATIONS.md#expression-templates) for the precise syntax, permissions and engine differences.

[Editor](../../app/client/src/core/ui/ExpressionTextEditor.vue) · [Document and positions](../../app/client/src/core/ui/expression-document.ts) · [Tag settings](../../app/client/src/core/ui/ExpressionTagSettings.vue) · [Source picker](../../app/client/src/core/ui/ExpressionInsertMenu.vue)

## Filter fields and dropdown menus

Every condition uses the same searchable field dropdown for its left operand. Relation values, linked fields and any further levels available in the context open through Nuxt UI submenus. A rule that accepts an expression as its left operand offers **Edit expression source** in that same dropdown. An Fx icon marks an expression. **Use field value** replaces it with the selected field. Selecting the same field preserves the expression, and switching between subjects retains each subject's draft while the rule is open. The right operand keeps its type-specific input and uses the shared insertion menu wherever expressions are available.

Dropdowns keep search and actions visible while their items scroll. The application uses the record table's scrollbar color, dimensions and 700 ms hide delay. It hides the track and arrow buttons. The table and expression menus use Reka overlay tracks, including inside submenus. Other Nuxt UI dropdowns keep the widget's scroll viewport and apply the same scrollbar appearance and timing through the shared theme. The browser controls the gutter on those native viewports. [Filter condition](../../app/client/src/core/filters/FilterConditionEditor.vue) · [Scrollbar styles](../../app/client/src/styles/foundation.css)

## Field configuration and specialized forms

### Administration

The settings shell gives General, Profile, Appearance, Backup, Catalogs, Metadata, Storage and Translations up to 640 px of content plus page gutters. Other administration pages have a maximum width of 1280 px. The workflow editor fills the available width. The field-editing modal allows 640 px for form content and 10 px at either side. Its four 160 px tracks give an ordinary field or conditional-rule button two tracks. Each ordinary cell has 5 px of padding on either side; the control fills the space between them. The tracks share the width available after the scrollbar. The option editor uses all four tracks. Elsewhere in administration and settings, ordinary fields occupy 320 px when space permits. A segmented field includes all its actions in that width. Its selection list aligns to the entire field. The filter builder uses a separate layout. A condition keeps its field, operator, value and removal button in one row when the available width permits. Pairs of ordinary settings fields wrap when both fields and the gap cannot fit. A narrower container shrinks the field and list together. Settings opened from a card or table use the same field widths. The desktop workflow inspector fits two 320 px fields for an HTTP key/value pair. Permission matrices scroll horizontally while their editing selectors keep the standard width. Command menus, the icon/color palette, buttons, switch indicators and checkboxes retain their native size. [Settings shell](../../app/client/src/core/shell/SettingsShell.vue) · [Field dialog](../../app/client/src/platform/configuration/views/FieldDialog.vue)

The option editor shows a single header for key, value and preview. Each option occupies one row with a reorder handle, color picker, key, label, badge preview, settings and a removal or deactivation action. The first color picker starts 5 px inside the option editor. The handle uses that reserve and the outer gutter. Hover or keyboard focus reveals it without shifting the row; it remains visible on touch. New options are added in the bottom row. On narrow screens the option rows scroll together horizontally. Draft field options can be removed. Deactivating a published option preserves its key and label in historical selections. [Option sources](OPTIONS.md)


Use `USelect` for a short fixed set such as Boolean display, generator version, aggregate or copy mode. A searchable catalogue uses `USelectMenu`. Free text with suggestions uses `UInputMenu mode="autocomplete"` so it can retain arbitrary formats. Numeric configuration such as limit, skip, timeout, min/max, precision, length and item counts uses the shared text-based numeric input. Settings for unique, required and nullable use named library checkboxes. The color palette uses `UColorPicker`. The [combined icon-and-color picker](../../app/client/src/core/ui/AppearancePicker.vue) retains its shared palette and preview. Authentication uses `UAuthForm` and its password visibility action. [Configuration fields](../../app/client/src/platform/configuration/views/FieldConfigEditor.vue) · [Authentication form](../../app/client/src/core/forms/CommandAuthForm.vue)

### Condition operands

Field rules use the shared expression input for the left operand. Fx stays active and focuses the editor when clicked. The rule determines which fields the insertion menu offers. The right operand starts with the control for the selected operator and can switch to an expression where supported. Equality against an enum offers enum keys. `in` and `not_in` use a collection of the appropriate operand type. String and enum lists use InputTags, and numbers, dates and Booleans can use typed rows. `relation_many has` and `not_has` take a single reference. A relation operator accepting several references uses the multiple control. Fragment operators use a short text input. Search can thus address an incomplete or historical contact value without passing it through record-input normalization. Empty/not-empty operators have no value control. A date range is appropriate only where the data or operator explicitly represents both endpoints. [Operand projections](../../app/client/src/core/filters/condition-types.ts) · [Query semantics](QUERIES.md) · [Field rules](FIELD_RULES.md)

### Specialized forms

- **Working hours.** On planning resource and performer cards, `workingHours` opens a modal from its compact summary. A select chooses unlimited, daily or weekly. Each interval is a named field group containing separate start and end `UInputTime` values and a remove button. A badge marks an end on the following day. Immutable schedules show the formatted intervals without edit actions. [Working hours control](../../app/client/src/core/resources/WorkingHoursControl.vue)
- **Workflow row collections.** A workflow can request several columns per row. Its `UTable` embeds the typed human form fields in its cells. Narrow layouts use one `UCard` per row. Row additions, deletions, requiredness and validation belong to the collection. [Workflow collection](../../app/client/src/platform/automations/views/HumanCollectionInput.vue)
- **Unsupported fields.** The registry resolves an unknown field descriptor to its fallback reader/editor. Adding a product field requires registering its handler and readers, publishing its capabilities and documenting its inputs, immutable presentation, source contexts and storage contract. [Registry](../../app/client/src/core/fields/registry.ts)

Verify a change through its normal surfaces with representative input, immutable values, keyboard and pointer access, narrow widths and the relevant themes. Test compact projections separately from full editors, and include transitions between resting, active, invalid and saved states. [UI testing](../TESTING.md#user-interface-testing)

## Local icons

Use [AppIcon](../../app/client/src/core/ui/AppIcon.vue) for application icons, including identifiers read from stored records, navigation and actions. Its catalogue preserves application aliases, legacy `i-tabler-` and `i-lucide-` prefixes and picker spellings such as `align-left2`. Retired Tabler names such as `align-justified` retain the glyph used by their former Tabler Vue aliases. Unknown identifiers use the object glyph. The picker includes outline icons, provides translated labels and search terms for curated entries, and stores the selected ID. Existing filled identifiers still render. The picker adds the next page near the bottom of the scroll area and shows the scrollbar while scrolling.

The [Vite icon plugin](../../app/client/build/tabler-icons.ts) reads the published Iconify Tabler collection during compilation. The [supported names list](../../app/client/build/tabler-icon-names.json) preserves the icon set already available in MP CRM. When updating the collection, keep each supported glyph resolvable and update the list deliberately when expanding the picker. Curated AppIcon glyphs ship with the application. The picker index and optional glyphs load separately from the same origin. The Markdown editor loads its small synchronous command set with the editor. All three use Iconify's offline Vue renderer with icon data. Tabler outlines inherit the stroke width from the SVG root so callers can retain their own sizing and stroke settings. Nuxt UI's internal icons use its existing local Vite bundle.

The client CI build uses Vite's production manifest to check that the catalogue and its glyph partitions stay lazy and that the partitions have no additional chunk dependencies. The existing gzip budgets are 64,000 bytes for the catalogue with its transitive dependencies outside the startup graph plus the largest partition, and 4,000 bytes for any optional glyph partition. To run the same check locally, use `pnpm --dir app build --manifest` followed by `node app/client/scripts/check-icon-budget.mjs app/client/dist`.

## Pointer drag

[The shared pointer adapter](../../app/client/src/core/ui/use-pointer-drag.ts) uses dnd-kit's DOM pointer sensor for table columns, sidebar navigation, task rows and list navigation, Gantt deadline markers, ordinary and task kanban boards, layout settings, and record card layout authoring. A document has one pending or active gesture across these surfaces. The sensor owns pointer identity, activation and captured movement. The adapter ends the session on release, cancellation, capture loss, blur, Escape, document hiding or source disposal. A surface whose preview redraws a dragged item keeps the sensor attached to its root. Mobile kanban cards permit a quick swipe and start a drag only when movement follows a stationary hold. Each surface supplies its own preview, destination rules, keyboard controls and commit.

Export columns, enum options and dashboard tabs use [dnd-kit's sortable lists](../../app/client/src/core/ui/use-sortable-list.ts) with the same pointer sensor. Sortable handles collisions, in-drag ordering, feedback and autoscroll. The application stores the new order after an accepted release inside the list. Cancellation restores the original order, and the editor keeps aliases and option drafts associated with their row identifiers. The sortable list accepts horizontal or vertical activation. Dashboard tabs inherit horizontal activation and use the moved tab identifier to persist order while preserving active selection. Keyboard movement uses the same order update as a pointer drop.

The Gantt deadline marker belongs to CRM and only saves a shift released within the timeline plot. VueGantt owns the chart's bar, resize and dependency gestures. FullCalendar owns its event and resource interactions. Native file drops remain at the browser boundary.

## Page messages

The application mounts one [page message host](../../app/client/src/core/ui/PageMessageHost.vue)
for the current view. An operation uses
[usePageMessage](../../app/client/src/core/ui/page-messages.ts) to show a Nuxt UI
Alert with a localized title and optional description. The stack is centered in
the viewport below the application header and fits narrow screens up to a
maximum width of 640 px. Each subtle Alert sits on an opaque page-background
layer that shares its bounds and corner radius. Gaps between alerts stay transparent.
Messages slide down on arrival and respect the user's
reduced-motion preference. The shared duration settings in `page-messages.ts`
give errors and warnings five seconds and successes one second. Information
stays visible until dismissed with its close button. A replacement gets a new
deadline, and leaving the owning view clears its message.

The unique field set editor uses this host. A validation rejection marks
the multiselect invalid through FormField and keeps its selection available for
correction. The alert names the affected fields and explains the server's
reason. Only confirmed changes enter the saved list. Transport and permission
failures use the same host without marking valid input invalid. Other consumers
still use their existing feedback paths during migration.

Record creation and editing use the same host for local and server field
validation. The form associates each returned field key with its control,
marks the control invalid and displays its translated label and the reason in
the page alert. Rejection keeps the editor open with its current input.
Dismissing or timing out the alert does not discard the draft or clear the
field's invalid state. The user can correct the value and submit again.
A pipeline transition that asks for extra fields keeps that dialog open when
the server rejects one of its inputs. When the original form must handle the
refusal, it retains supplemental values belonging to the same record.
