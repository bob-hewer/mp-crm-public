# Workflows

A [definition](../../app/server/src/mp_crm/core/workflows/definition.py) describes typed nodes and edges, a trigger, and the graph entry contract. Nodes bind values from trigger data, prior steps and typed expressions. The graph validates connectivity and structural limits. Publication checks data types, resource references, permitted capabilities and metadata dependencies.

Draft authoring, publishing a version and activating it are distinct [API operations](../../app/server/src/mp_crm/api/workflow_routes.py). Authored workflow and action resources can be carried by a configuration bundle. Activation determines which version can receive new triggers. Some trigger types require an explicit execution authority because no interactive user is present.

The [publication validator](../../app/server/src/mp_crm/core/workflows/publication.py) is the authoritative check for deployable definitions. The client graph editor helps author candidate definitions. Palette items use the [shared pointer adapter](UI_COMPONENTS.md#pointer-drag) and commit insertion on release over the canvas. Vue Flow manages movement and connection gestures within the graph. See [workflow execution](WORKFLOW_EXECUTION.md) for runtime state.

The editor and its run history fill the settings viewport provided by the application shell. Long lists in the palette, inspector and history scroll within their panels.

The **End** step in **Utilities** completes its branch and returns the configured **Result** value. In a called workflow this value becomes the caller's step output. In a loop body it becomes the result of that iteration. A branch without an explicit End step returns the output of its last step.

## Expression versions

New `fx` bindings authored in the editor store the source and semantics version
in the existing reserved `$expr` or `$template` envelope, for example
`{"$expr":{"source":"input.amount + 1","version":2}}`. A string inside the
envelope retains the original semantics. The editor preserves the source
format when opening, editing or temporarily disabling an existing binding.
Ordinary JSON objects with other keys retain their literal meaning. Publication
validates each binding against the node's available references and destination
type. See [calculation profiles](CALCULATIONS.md#consumers-and-compatibility).

## Authoring substitutions in forms

The form and approval editors use the workflow binding control for titles, descriptions, assignees, field and collection column keys and labels, and approval button labels. Source choices come from the node's trigger and upstream steps. The [form template](../../app/server/src/mp_crm/core/workflows/form_templates.py) resolves authored fragments for each run and validates the rendered form before delivery.

Downstream field and collection column references use a static key. A field whose label is computed still appears in the source catalogue under its stable key. The server's definition format also accepts some symbolic fragments in form configuration beyond what the editor exposes. The rendered form and the available response keys can then depend on the input of an individual run.

The [user form collection](../../app/client/src/platform/automations/views/HumanCollectionInput.vue) uses the same typed field as a standalone answer. Wide collections render editable table cells and narrow collections render one card per row. Per-row input and validation state survive the layout switch.
