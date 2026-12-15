# Actions and workflows in Go

A process describes a task on one object. A button, an API request or a trigger starts a run of its published version. The [workflow package](../../mp-backend/internal/core/workflows) owns the definition, binding rules and graph checks. The [record repository](../../mp-backend/internal/postgres/workflow_store.go) binds the graph to published fields, subprocesses and integration identities. The [HTTP adapter](../../mp-backend/internal/api/recordhttp/workflows.go) exposes selected operations on the [two API surfaces](../ARCHITECTURE.md#browser-and-integration-api-contracts).

## Publish a process

An administrator or authorized human delegate edits a draft with `GET` and `PUT /api/web/admin/workflows/{key}`. Use an ASCII lowercase letter followed by up to 62 letters or digits for process keys, node names and parameters. Browser mutations require a trusted origin and CSRF header.

`GET /api/web/admin/workflows` lists drafts in key order within the caller’s [editor access](#editing-and-running-in-the-browser). Each item reports the key, draft revision, label, object, configured scope, placements, optional button settings and active version number. The separate `publishedLabel`, `publishedObject`, `publishedScope` and `pipeline` describe the active version. Pipeline and subprocess selectors use these values so an unfinished edit cannot redirect a launch. Supply the returned `nextCursor` as `cursor` to continue after the last key. The default `limit` is 50 and the allowed range is 1 through 200.

For example, given a `Note` object with a writable text field `name`, send the following body to `PUT /api/web/admin/workflows/createNote`.

```json
{
  "revision": 0,
  "definition": {
    "label": "Create note",
    "object": "Note",
    "scope": "object",
    "placements": ["button", "api"],
    "parameters": {"title": {"kind": "text", "required": true}},
    "start": "add",
    "nodes": {
      "add": {
        "kind": "command",
        "commands": [{"op": "create", "object": "Note", "values": {"name": {"ref": "input.title"}}}]
      }
    }
  }
}
```

Revision zero creates a draft. Use the returned `revision` for subsequent edits and for `POST /api/web/admin/workflows/createNote/publish` with `{"revision":1,"active":true}`. A stale revision yields 409. A draft can have unresolved edges. Publication validates the reachable graph, types, commands and destinations. Validation issues identify the affected `input` and, when applicable, `node`. Failure leaves the previous version active.

The `published` number identifies the active version, or zero when inactive. Each publication freezes the definition and the versions of called processes and compensation. A run keeps those versions through waits and retries. Publishing with `active:false` increments the edit revision and stops new direct starts. Replacing or deactivating a publication retires its outstanding date and cron triggers. Existing running processes retain their own timers.

## Editing and running in the browser

The [Automations screen](../../mp-frontend/src/workspace/Workflows.tsx) at `/crm/workflows` provides available button actions, pending assignments and personal run history. Administrators can delegate graph access through [resource permissions](ACL.md#file-and-administration-permissions). The drafts tab supports creating a new draft with `automations.create`. The list and `/crm/workflows/{key}` require `automations.read`. A reader can inspect the complete graph. Saving an existing graph requires `automations.update`. The separate actions settings page edits the same versioned definition and preserves its graph. An action belongs to one process. Its key is the process key. Configure its steps in the graph editor before publishing.

The `/crm/workflow-actions` page supports [delegated action management](ACL.md#file-and-administration-permissions). The same administration endpoints check `admin/actions` for `read` on list and detail requests, `create` on revision zero and `update` on subsequent saves. The repository restricts these operations to manual actions with at least one placement, no automatic trigger and a visible object the caller can read. A change of object requires access to both objects. The listing applies this restriction before pagination. A delegate receives launch settings with an empty graph. On save the repository locks the old revision, rejects supplied steps and preserves the stored graph and compensation. A graph reader with only action editing rights may also return the unchanged graph. Adding a manual placement while editing a graph requires `actions.create`. Changing or removing one, including changes to its button, parameters, scope or target, requires `actions.update`. The list marks mixed manual and automatic sources with `combined` so the delegated manual editor omits those drafts.

Delegated publication and deactivation require `automations.read`, `automations.update` and `triggers.update`. The repository checks the publisher’s access to the process commands before activating a version. Binding a webhook or replacing or stopping a version bound to one also requires `webhooks.update`. The draft list reports `webhook` for the edited definition and `publishedWebhook` for the active version. The detail response also identifies the active binding. This prevents a draft that removed a webhook from hiding the permission needed to retire it. Scheduling a workflow uses its published trigger and requires no queue management grant.

A new process shows only the trigger. A new process defaults to a button when the editor can add a manual action. Otherwise the editor starts with a subprocess. Creation from a pipeline sets the object and the record transition trigger. The start symbol represents the definition’s placements and trigger settings. Selecting it opens Trigger settings. The action button appearance lives in a collapsible card section within these settings. Multiple sources on an existing process remain available together. A partially configured webhook, date or schedule stays visible as the selected source and blocks saving until it can be represented in the definition. The diagram connects the trigger to `start`. Empty drafts store an empty step map and an empty start key. The first inserted step becomes the entry point. The synthetic trigger never consumes a step key or counts towards the execution limit.

The [editor](../../mp-frontend/src/workspace/Workflows.tsx) groups the supported step kinds in a palette beside the diagram. Drag a step onto the canvas or activate its button by mouse or keyboard. Both use the [same graph operation](../../mp-frontend/src/workspace/workflow-model.ts) to insert on the chosen branch or before a terminal step. An empty step key generates an unused name. An invalid or duplicate key blocks insertion, as does reaching 64 steps. Connect steps by dragging their ports or choosing a destination for each branch. A disconnected draft can be saved but cannot be published.

The palette delegates pointer drags from its enabled step buttons to dnd-kit. The [diagram](../../mp-frontend/src/workspace/WorkflowCanvas.tsx) ignores cancelled gestures and releases outside its viewport. React Flow converts the final pointer position into diagram coordinates so the new step remains centered under the pointer after panning or zooming. Button insertion finds an unoccupied position near the selection and fits the graph. The workspace theme determines the diagram's colors independently of the browser preference. React Flow keeps local positions through changes to edges and labels. Dagre arranges the graph when the editor opens and on explicit rearrangement. The workflow API stores only the process definition, so reopening the editor loses manual placement and zoom. This keeps diagram preferences outside process revision and publication checks.

The right panel shows Trigger settings for the start symbol and Step settings for a selected step. Both reuse the same panel and field spacing. Switching the selection preserves unsaved changes in the definition. The [step editor](../../mp-frontend/src/workspace/WorkflowNode.tsx) uses four 160 px tracks within 640 px. Standard fields occupy two tracks, longer fields up to four. When the work area cannot accommodate both side panels and the diagram, settings move below the diagram and narrow layouts use one field per row. The editor uses the shared schema query to render translated field captions while bindings retain their keys. Reference suggestions include context, inputs and outputs shared by every path into the selected step. Publication checks types and target permissions again. A conflict keeps local edits visible and requires reloading the current revision before overwriting it.

The [binding editor](../../mp-frontend/src/workspace/WorkflowFields.tsx) uses the shared [expression field](../../mp-frontend/src/ui/ExpressionField.tsx). Pick a substitution in the field menu or clear it to return to the literal control. For an assignee this restores the user picker. Fx opens the formula editor and requests the functions supported by the Go executor. Switching modes retains the inactive draft while the field stays mounted. Saving sends exactly one active [binding](#graph-and-values). Compound values, collections and untyped HTTP arguments use JSON for literals. Calls and loops use declared child parameters when the editor can obtain the matching published contract. Without that contract, arguments remain editable by key. Opening the child editor starts a separate tab and leaves the parent draft in memory without saving it.

The [integration picker](../../mp-frontend/src/workspace/WorkflowIntegration.tsx) opens the same [directory](../../mp-frontend/src/workspace/integration-directory.ts) used by the integration settings. For an incoming webhook it lists active keys with both record scopes. For an HTTP step, select an active integration with record read access, then select an outgoing subscription by its public origin, object and ID. Search and paging apply to the integration directory before scope filtering. The editor keeps only the selected ID. Each publication checks the binding again.

An optional `button` stores a caption in `label`, an icon, a theme color, a visual variant, `iconOnly` and an integer `position` from −100 to 100. Browser actions sort by position and then key. The button placement controls visibility. A button can use the process label as its caption. Parameters can carry a separate display label. Human steps accept a static `task.title` and `task.description`. Approvals can set `task.approve` and `task.reject` to label the true and false answers. Pending assignments use the frozen version of these instructions. Labels do not change input keys or decision values. Integration clients retain the machine-readable contract without these browser presentation settings.

The [record list](../../mp-frontend/src/workspace/RecordList.tsx) displays published object buttons for its current object. Choose **Select records** in the view options to switch to selection buttons. A single checked row also enables record actions. Empty selections, selections exceeding 200 rows and interrupted live views cannot launch a selection. The dialog takes a copy of the checked IDs when opened. A filter or a changing page cannot widen that selection. The server checks current access at preview and launch. Changes to a row after selection can affect what the process reads.

For a known single record, clicking a published button without parameters checks the publication and starts the run directly. The [action controls](../../mp-frontend/src/workspace/Actions.tsx) block another click while the request is pending and reuse the start key for a retry of the same version and record after a lost response. Running the button requires permission to execute the action and access to the records involved. The shared action dialog for other launches uses the current record on a card or offers a record picker from Automations. The dialog checks inputs against the selected publication before starting a run. Edits invalidate this preview. A retry of the unchanged start reuses its idempotency key. A preview has no reservation, so a later server refusal still needs user attention.

Actions and assignments use the same [typed inputs](../../mp-frontend/src/workspace/WorkflowInput.tsx). Each collection row has a control for its item type. The [collection control](../../mp-frontend/src/ui/CollectionControl.tsx) reports the local draft, including a filled last row, through `onValuesChange` without a record binding. An untouched optional collection is omitted. **Send empty collection** passes an explicit `[]`. Only JSON values require JSON notation. Date and time prompts use the workspace time zone, reject nonexistent local times during clock changes and send an instant. History uses that same time zone. Refused answers retain the draft while the dialog stays open. Closing a dialog with unfinished input asks for confirmation before discarding it.

For a pending approval, the web inbox and run details include `approval: true` from the frozen node definition. The dialog offers two explicit actions that send the node key and `values.approved` as `true` or `false`. A failed submission leaves the chosen decision visible for retry. An ordinary form may also contain a field named `approved` and keeps the standard form controls. The approval accepts only the decision. Use a separate form step to request a comment. Integration responses omit the browser flag. Assignment alone gives no right to cancel the run.

## Discover and invoke actions

Use the following routes relative to `/api/web` or `/api/v1`. Integration calls require a live key with `records:read` and `records:write` for execution. The caller needs current permissions on the object, selected records and operations in the definition.

| Operation | Contract |
| --- | --- |
| `GET /actions` | Returns `items` with key, label, version, object, scope, parameters and placements. The browser selects `button` and integrations select `api`. |
| `POST /actions/{key}/preview` | Checks placement, input, selection and permissions. Returns 200 with `version`. It creates no job and reserves no records. |
| `POST /actions/{key}/run` | Accepts the same body and a required `Idempotency-Key`. Returns 202 with run `id` and `version`. |
| `GET /workflow-runs/{id}` | Returns progress and history to the initiating identity or the currently assigned human, subject to read permissions. Inputs, intermediate values and remote response bodies stay private. |
| `POST /workflow-runs/{id}/retry` | The initiator can repeat a failed node at its saved iteration. Retry a failed child using the child ID in the parent's history. |
| `POST /workflow-runs/{id}/cancel` | The initiator can cancel a root run and its unfinished descendants. Both control operations take an empty body and return 204. |

For the example, submit `{"values":{"title":"Follow up"}}` to `/actions/createNote/preview` and then `/actions/createNote/run`. Object scope needs no row ID. Record scope requires `id`. Selection scope requires `ids` with 1 to 200 distinct accessible record IDs. Omit `values` when there are no inputs.

An incoming webhook uses `POST /api/v1/webhooks/{key}` with the same body and replay contract as a run. Configure `trigger.webhookKey` with the UUID of its dedicated API key. Authenticate using that key's Bearer secret. A webhook needs no button or API placement. Only the bound integration can invoke this route. See [integration discovery](GO_OPENAPI.md) for the available paths.

Use a unique replay key per initiating user and reuse it after losing the response. A matching request returns the original receipt even after publication has changed the action or its inputs. Changing the process key, mode or input under the same key causes a conflict. The caller must still have access. Send the header only for starts and incoming webhooks on these routes.

## Graph and values

Start at `start`. Use `next` on each nonterminal node and `else` for the negative branch of conditions and approvals. A single `command` can finish without a successor. A larger graph must be acyclic with at most 64 reachable nodes and no disconnected nodes. At a join, a binding may reference only outputs available on every incoming path.

Parameters declare `kind` and optional `required`. Supported kinds are `text`, `integer`, `decimal`, `boolean`, `uuid`, `date`, `datetime` and `json`. Append `[]` for a collection of up to 200 values. An input binding uses exactly one of `{"literal":2}`, `{"ref":"input.quantity"}` or a [formula](CALCULATIONS.md) such as `{"expression":"{fetch.qty} > 1"}`. The process provides `context.actor` and, where applicable, `context.id`, `context.ids`, `context.from` and `context.to`. The saved execution data is limited to 1 MiB per run.

| Kind | Inputs and result |
| --- | --- |
| `read` | Supply `object`, an `id` binding and `fields`. Later nodes can use the authorized outputs under the node name, including `id` and `version`. A fixed-target relation provides a UUID at `fetch.owner.id` or a UUID list at `fetch.links.ids` when the step is named `fetch`. The ID list contains only the links visible to the reader. Polymorphic references retain the object identity. |
| `command`, `compound-command` | Supply one command or a group of 1 to 32 commands in `commands`. A group commits atomically. When the final command returns a row, its `id` and `version` are available to later nodes. |
| `condition` | A boolean `test` chooses `next` or `else`. |
| `call`, `foreach` | Name an object-scoped child in `process` and bind its parameters in `with`. A loop takes an `items` collection and a `limit` from 1 to 200. It rejects larger inputs and exposes `loop.item` for each child. Completion of a child resumes its parent. |
| `http` | Supply the UUID of an [outgoing subscription](GO_WEBHOOKS.md) in `destination` and JSON member bindings in `with`. The owning API identity or a human administrator can send. The definition contains no endpoint credentials. |
| `wait` | Set `seconds` from 1 to 31,536,000. The worker releases the queue until the stored wake-up time. |
| `form`, `approval` | Bind `assignee` to a human user UUID. A form declares its parameters in `form` and returns the answers under the node name. An approval named `review` branches on `approved` and exposes the decision as `review.approved` to downstream steps. |
| `end` | Finish the run and resume the parent if present. |

Every record command specifies `object` and `op`. A `create` accepts `values`. Other operations require bindings for `id` and the expected `version`. Use `values` for `update` and for additional changes on a [transition](GO_PIPELINES.md) with `to`. A `delete` takes no values. A `link` or `unlink` takes `field`, `targetObject` and a `targetId` binding. All commands in one group read the incoming bindings. Use a subsequent node to consume a command result. Commands use normal record validation, permissions and history. Network calls, waits and child runs each require a separate node.

## Triggers and human work

* `trigger.events` accepts `create`, `update`, `delete` and `restore`. A record change starts the matching record-scoped processes as the writer. A pipeline edge names a process for the same object with `trigger.pipeline` enabled. A single record transaction commits the change and its requests.
* On [Task](GO_TASKS.md), `trigger.events` also accepts `task_assigned`, `task_rescheduled`, `task_completed`, `task_cancelled` and `task_reopened`. Assignment means a change to a nonempty assignee, including on creation. Rescheduling compares start, end, deadline and duration on edits. Reopening moves a closed task back to open or in progress. One journal entry starts each matching process once, even when both `update` and a task event match.
* `trigger.dateField` schedules a record-scoped occurrence on creation, restoration or a change to the selected date or datetime. A date means midnight UTC. Clearing or changing the field or deleting the record retires the prior pending occurrence. Publication itself does not scan historical records.
* `trigger.cron` and `trigger.zone` schedule an object-scoped run under the publisher. Use five cron fields and an IANA zone. The durable job carries the version and due instant. It creates one run for that occurrence and schedules the next from that instant in one transaction. Missed occurrences can be processed after a restart.
* Automatic triggers cannot require missing user inputs. `suppressTriggers:true` suppresses further record and pipeline starts from the process's own writes. The cause identifies the triggering change or run. Automation depth, including child calls, is limited to eight levels.

`GET /api/web/workflow-inbox` lists up to 200 pending assignments after applying the current user's read permissions. Use `POST /api/web/workflow-runs/{id}/answer` with the current node and typed answers, for example `{"node":"review","values":{"approved":true}}`. Only the assigned user can answer. A successful answer returns 204. The server checks the original executor's current permissions before continuing. Approval never transfers the approver's privileges to that account.

## Execution and recovery

`GET /api/web/workflow-runs` lists runs initiated by the current browser account, newest first by creation time and ID. Supply `process` to filter by process key, including inactive processes. Each item gives the run ID, process, version, status, node and creation time. Use `nextCursor` as the next request's `cursor` with the same filter. One page defaults to 50 entries and accepts a `limit` from 1 through 200. Current object and record access apply before the page boundary. An administrator sees their own runs. Work assigned by a different initiator appears in the inbox while it awaits an answer.

The [history view](../../mp-frontend/src/workspace/WorkflowHistory.tsx) links the source record and related runs. Details include assignments, wake times and the outcome of each attempt, including an unconfirmed delivery. The response includes all steps. The browser renders the latest 50 first and reveals earlier steps on demand. A visible pending, running or waiting detail refreshes every five seconds until a read fails, the user begins answering a task or the user opens a cancellation confirmation. The history list refreshes when the user returns from a run. Cancelling a run requires confirmation and is available only on the root.

The [worker](../../mp-backend/internal/postgres/workflow_runtime.go) uses the [durable workflow queues](GO_JOBS.md). A run stores its actor, publication, current node, iteration, values, parent and any wake time or assignee. Its status is `pending`, `running`, `waiting`, `completed`, `failed` or `cancelled`. The append-only step history records outcomes, iterations, child runs and delivery IDs. A read pins the applicable permission revision for its outputs. A change to that revision or the metadata model prevents later use of the saved values.

Each database step locks the run and checks the job lease, node and iteration. It commits the changes, step history, continuation and next queued work together. A stale ticket cannot repeat a completed step. A rejected command rolls back its changes before recording failure. Earlier completed steps remain committed.

HTTP steps record `sending` before leaving the transaction. The receiver must deduplicate on the delivery ID formed from run, node and iteration. A lost acknowledgment can repeat a successful remote call. History distinguishes `delivered`, definitive failure and `unknown`. An uncertain result schedules a delayed attempt with the same ID, up to eight attempts before manual retry. Cancelling a run cannot recall an in-flight call. A late outcome remains visible without resuming the run.

For explicit compensation, set `compensation` to an object-scoped process with no parameters. Cancellation starts that pinned process if a command committed or a delivery was confirmed in the run tree before cancellation. Its ID appears in cancellation history. It is an independent action whose result must be checked. Cancellation alone never rolls back a completed external effect.
