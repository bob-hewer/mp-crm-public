# UI components

This is a **design reference** for record fields, forms and interactions. It describes the intended experience on future CRM screens. The [React runtime](CLIENT_RUNTIME.md) lists the screens, libraries and checks currently available. The [authentication form](../../mp-frontend/src/AuthForm.tsx) uses native fields and an inline alert. A component described here may still need an implementation, and a design example grants no API capability.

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

Use a shared reader and editor for each field family. A surface supplies the current projection, accessible label, density, editing session and actions. Keep an editor's draft through a change in focus or appearance. The surrounding form owns submission and error reconciliation.

| Surface | Intended placement and behavior |
| --- | --- |
| Record and task cards | Compact values in headings, sections or rows. Clicking an editable value activates its editor in place. |
| Creation, quick creation and bulk edits | A compact form keeps pending inputs together until submission. In a bulk edit distinguish untouched fields from an explicit clear. |
| Tables and related sections | Keep the cell dimensions stable when entering edit mode. Let long text and documents expand in a separate editor. Scrolling a row out of view must preserve its draft. |
| [Boards, calendars and summaries](GO_PRESENTATION.md) | Project the authorized display value. Opening a record or moving a card requires the corresponding operation. |
| Settings and rule editors | Use the regular control size and the applicable type, options and operand constraints. Preserve separate literal and expression drafts. |
| [Workflow actions](GO_WORKFLOWS.md#discover-and-invoke-actions) | Show only the published inputs of the selected action. Retain the current values when submission fails. |

### Which types a surface can offer

- Offer only types supported by the published field, query operator or action. A filter may accept a text fragment where a record requires a complete address.
- Use the displayed relation endpoint and its permitted targets to choose single, multiple or polymorphic controls.
- Offer files, images and documents only through the supported upload, read and editing operations.
- Render identifiers, audit attributes and computed results from the authorized projection. Never send these server-owned values back as ordinary edits.

## Field states, labels and actions

| State or placement | Interaction and appearance |
| --- | --- |
| Editable card value at rest | Use a quiet background. The first focus or click should activate the field with the current value and any local draft. |
| Editing | Show a clear outline without changing the allocated width. Keep labels, spacing and action segments stable. |
| Immutable value | Keep text at normal opacity with no edit caret. A link, badge, avatar, document or file can have its own authorized action. |
| Required, visible and editable | Follow the [evaluated rules](FIELD_VALUES_GO.md#field-state-on-the-form). A setting that hides a placement can leave an authorized value available to a rule. A [hidden field](GO_METADATA.md#hidden-record-fields) or denied value must stay out of the projection. |
| Label | Give every control an accessible name even when its visible label is omitted. Associate required state, help and errors with the input. Support vertical labels and compact horizontal rows. |
| Incomplete or invalid | Preserve the text, incomplete row or time segment. Mark invalid input with `aria-invalid` and link the reason to the affected control. Keep the error understandable without color. |
| Keyboard focus | Show a visible focus treatment on the control, including focus inside a segmented input. Buttons, checkboxes, switches and radio buttons need their own keyboard indication. |

For a create-only value, allow changes while editing a creation draft. After the first successful save, use the returned permissions. A [protected field](ACL.md#protected-field-values) that the user can read uses its ordinary editor and receives only the operations allowed by the schema.

### Action placement

| Action | Position and behavior |
| --- | --- |
| Copy a scalar | Place the copy button next to a vertical label or at the end of a compact value. Offer it when a copyable value is present. In collections, act on the selected row. |
| Copy a title | Place one neutral icon button immediately after the title. Confirm a successful clipboard write with a check mark and a tooltip. Preserve focus and the editing mode. |
| Open, call, email or clear | Use trailing controls with localized accessible names. Only offer safe destinations. A required field must retain its last required value. |
| Remove an item | Use the tag's removal action or a separate row button. Preserve all remaining values and pending edits. |
| Reference actions | After the value, order the permitted actions as open target, expanded selection, unlink and expression mode. Omit the copy action. |
| Expression mode | Place the Fx toggle last. Preserve its pressed state on blur and keep keyboard focus distinct. |
| Save feedback | Distinguish pending, accepted and failed submissions. Copying, expanding or navigating should never save a changed value by itself. |

Join adjacent segments along their shared edge. Allocate the remaining width to the value. Keep single-line icon actions square and allow a wrapping group to grow vertically. Apply invalid state to the whole segmented control. Give nested selectors their own internal focus behavior.

## Text and contact fields

| Field | Reading and editing |
| --- | --- |
| `short_text` | Use one line or heading typography for a title. Suggestions can assist entry while preserving free text. |
| `long_text` | Preserve line breaks. Expand a compact value in place where space permits. Keep multiline editing available from a table. |
| `url` | Keep unfinished input editable. Enable navigation only for an accepted HTTP or HTTPS address. |
| `email` | Retain the draft on an invalid paste. A complete address can expose a mail action. |
| `phone` | Present the country and number as one group with a searchable country selector. Format as the user types. A typed or pasted international number should update the selected country when it can be identified. |
| `contact` | Group kind, value and label. Apply the corresponding phone, email or URL behavior to the value. Keep the [contact attributes](FIELD_VALUES_GO.md#contacts-and-shared-choices) together. |

Use the phone library's country data and formatting rules. Preserve national digits when changing the selected country and keep partial international input editable. Do not insert example numbers or placeholders. For submission use the normalized international number required by the [phone codec](FIELD_VALUES_GO.md#factory-types). Leave incomplete input in the editor.

In a compact row the preferred phone width is 220 px, capped by the available column. Keep that width in empty, filled and active states. Start empty single-line text and numeric fields at the same preferred width.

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

- `string_array` supports separate rows with an addition row or editable tags. Free-text suggestions should preserve arbitrary valid strings.
- `multi_url`, `multi_email`, `multi_phone` and `multi_contact` reuse the corresponding scalar editors. Keep per-value actions and errors attached to the right item even if the user reorders the list while waiting for a response.
- `enum` shows a localized label for a stable key. A badge can carry its icon and color. Choose a simple control for a short fixed list and searchable selection for a larger catalog.
- `multi_enum` offers rows or tags with a shared selector. Keep already selected values visible as more results load. Preserve historical labels for inactive options and follow [available option rules](FIELD_VALUES_GO.md#available-options) for new choices.

Allow tag editing through the item itself. Keep an unfinished addition separate from the accepted items. Preserve item order where the type is ordered. Show any item-count error on the collection and a value-specific issue on its item.

## Relations

Use the [relation response](RECORDS.md#relation-labels-and-navigation) for each displayed value. A title can be visible even when the target is closed. When `canOpen` is false show plain text and any [authorized avatar](GO_IMAGES.md#avatars-on-closed-relations). Omit target navigation and do not request the original image, a cover or additional fields from that card. A multi-relation can mix open and closed targets. Evaluate each member independently.

- A single `relation` selects one target. A `parent` can add a target-object selector. Keep object type and identity together, since titles can repeat.
- A `relation_many` or `parent_many` value can wrap as tags, appear in rows or use a related table. Use the displayed endpoint's cardinality. A selector edits membership and a separate section action expands the view.
- Place the avatar before the title. Use initials and consistent fallback colors when a photo is missing. Respect the permissions on the source field, the [file grant](ACL.md#file-and-administration-permissions) and the image response.
- Offer quick suggestions while typing. The expanded picker opens below the whole control and closes the suggestion list. Preserve selections across pages. Keep a link to create a record only where creation is allowed.
- For a partial membership list submit an [atomic delta](RECORDS.md#atomic-membership-edits). Unseen members must survive the edit. A rejected change retains the proposed selection for correction.

## Documents and media

| Field | Reading and editing |
| --- | --- |
| `rich_text` | Render the [versioned document](FIELD_VALUES_GO.md#versioned-documents) using its supported nodes and marks. Keep editor commands out of a read-only placement. Explain any lossy conversion before replacing content. |
| `image` | Respect the field's avatar or cover role. Use the prepared size requested for the placement, retain the original only where access allows it and surface [image validation failures](GO_IMAGES.md#limits-and-failure-handling) on the field. |
| `attachments` | Show the authorized file entries with download and removal actions where permitted. Keep pending uploads and errors visible. Attach the returned file identities through the [record operation](GO_ATTACHMENTS.md#stage-a-file). |

For an attachment browser, render expandable field folders followed by related-record folders. Load each [tree level](GO_ATTACHMENTS.md#expand-the-attachment-tree) on demand. Honor returned limits and access decisions at every step.

## Generated and calculated fields

Display [generated values](GO_GENERATED_VALUES.md) from the server's saved record or draft preview. A UUID generator can offer versions 1, 4 and 7. An automatic number can preview its formatting and configured sequence. A visual example does not reserve a real identifier.

| Type | Authoring and display |
| --- | --- |
| `expression` | Use the shared expression editor and show the inferred result. |
| `lookup` | Choose the permitted relationship path, terminal field and supported storage or capture mode. |
| `rollup` | Choose a collection path and compatible aggregation. Offer only the operations supported by the result type. |

Render results through their own type and [read policy](CALCULATIONS.md#reading-from-either-api). On accepted changes refresh any [private draft results](CALCULATIONS.md#private-draft-results). An ordinary field's formula setting does not currently execute as a record calculation. Follow the [computed field contract](CALCULATIONS.md#computed-fields-in-go).

## Expression fields

- Use the regular field frame, density, error state and focus treatment. Render source references as compact tokens and make a read-only expression selectable without activating editing.
- Keep source spelling, whitespace, delimiters, escaping and incomplete input. Support range selection, input composition, paste, undo, redo and atomic deletion around tokens.
- Offer completion at the caret and a separate searchable source tree. Return focus and insert at the saved selection. Each consumer declares its allowed sources and result types.
- Keep literal and expression drafts independently. Save the original source and its binding or version envelope. Preserve exact decimal text.
- Follow the [template grammar](CALCULATIONS.md#expression-templates) and [filter semantics](QUERY_FILTERS_GO.md#editor-expressions-and-text-templates) for inferred results, null values and error handling.

## Field configuration and specialized forms

### Administration

Use a preferred width of 320 px for ordinary settings fields and 640 px for a two-column form. Include all action segments in that width. Wrap paired fields when they no longer fit. Let searchable menus follow the full control width. Keep wide permission matrices independently scrollable. A workflow canvas can fill the available space.

Use one header for option keys, labels and previews. Each row has a reorder handle, color and icon selection, a stable key, localized label, preview, settings and a removal or deactivation action. Keep the handle accessible by keyboard and touch. Add new options in the bottom row. Deactivating a published option must preserve its identity in previous selections.

### Condition operands

Choose operand controls from the [operator contract](QUERY_FILTERS_GO.md#operators-and-operands) and [field rules](FIELD_VALUES_GO.md#dynamic-rules). Equality against an enum uses its keys. Membership operators may need a collection, while a relation predicate can take a single reference. Empty-value tests take no operand. Offer an expression only where its type and sources are supported. An incomplete search fragment can be valid even when it would fail record input validation.

### Specialized forms

- **Working hours.** Open [resource hours](GO_RESOURCES.md#configuration) from a compact summary. Keep weekday selections, intervals and validation errors together.
- **Workflow inputs.** Preserve values when [a human task](GO_WORKFLOWS.md#triggers-and-human-work) is rejected. Recheck the active operation and permissions before retrying.
- **Unknown types.** Preserve the authorized value and provide a safe read-only fallback. Avoid writing a guessed value. Add a field family through the shared controls and test its consumers.

Verify each new control on its ordinary surfaces with keyboard, pointer, narrow layouts, immutable values, incomplete drafts and failed saves. See [UI testing](../TESTING.md#user-interface-testing).

## Local icons

Use the local Tabler React icon package listed in the [client manifest](../../mp-frontend/package.json). Supply localized accessible names for icon-only actions. Decorative glyphs should not repeat a label to assistive technology. Resolve a stored icon key through the supported catalog and use a safe fallback for an unknown key.

## Pointer drag

Use dnd-kit for sortable lists and draggable entries. Require an intentional drag before moving an item. Keep clicks, text selection and ordinary scrolling available. Show the prospective destination and keep the original position on cancellation. Provide a keyboard alternative and visible focus.

For [board moves](GO_PRESENTATION.md#kanban), use the authorized move operation and reconcile the accepted result. Preserve the previous state on a rejection and explain the failure. Keep dragging, resizing and ordinary activation separate.

## Page messages

Give page-level feedback a shared host below the header. Center the stack within the viewport and cap its width at 640 px. Use an opaque surface per message and transparent gaps. Respect reduced motion. The design calls for five seconds for errors and warnings, one second for success and explicit dismissal for information. Reset the deadline on replacement and clear messages when their view closes.

Associate [validation issues](FIELD_VALUES_GO.md#validation-boundary) with the submitted field, attribute and collection item. Show the localized label and permitted reason. Preserve the user's input and keep a rejected dialog open. Closing a page message leaves the invalid state on the field until corrected. Treat access failures and unavailable services separately from input errors.

Before submitting a record, check the [published validation profile](FIELD_VALUES_GO.md#browser-editor). Preserve partial text and distinguish missing input from an explicit clear. Use the server's validation operation when required. Reconcile only the result matching the submitted revision and local inputs. A failed request does not establish that the draft is valid.
