# Actions and workflows in Go

A process describes a task on one object. A button, an API request or a trigger starts a run of its published version. The [workflow package](../../mp-backend/internal/core/workflows) owns the definition, binding rules and graph checks. The [record repository](../../mp-backend/internal/postgres/workflow_store.go) binds the graph to published fields, subprocesses and integration identities. The [HTTP adapter](../../mp-backend/internal/api/recordhttp/workflows.go) exposes selected operations on the [two API surfaces](../ARCHITECTURE.md#browser-and-integration-api-contracts).

## Publish a process

A human administrator edits a draft with `GET` and `PUT /api/web/admin/workflows/{key}`. Use an ASCII lowercase letter followed by up to 62 letters or digits for process keys, node names and parameters. Browser mutations require a trusted origin and CSRF header.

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
| `read` | Supply `object`, an `id` binding and `fields`. Later nodes can use the authorized outputs under the node name, including `id` and `version`. |
| `command`, `compound-command` | Supply one command or a group of 1 to 32 commands in `commands`. A group commits atomically. When the final command returns a row, its `id` and `version` are available to later nodes. |
| `condition` | A boolean `test` chooses `next` or `else`. |
| `call`, `foreach` | Name an object-scoped child in `process` and bind its parameters in `with`. A loop takes an `items` collection and a `limit` from 1 to 200. It rejects larger inputs and exposes `loop.item` for each child. Completion of a child resumes its parent. |
| `http` | Supply the UUID of an [outgoing subscription](GO_WEBHOOKS.md) in `destination` and JSON member bindings in `with`. The owning API identity or a human administrator can send. The definition contains no endpoint credentials. |
| `wait` | Set `seconds` from 1 to 31,536,000. The worker releases the queue until the stored wake-up time. |
| `form`, `approval` | Bind `assignee` to a human user UUID. A form declares its parameters in `form` and returns the answers under the node name. An approval branches on `approved`. |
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

The [worker](../../mp-backend/internal/postgres/workflow_runtime.go) uses the [durable workflow queues](GO_JOBS.md). A run stores its actor, publication, current node, iteration, values, parent and any wake time or assignee. Its status is `pending`, `running`, `waiting`, `completed`, `failed` or `cancelled`. The append-only step history records outcomes, iterations, child runs and delivery IDs. A read pins the applicable permission revision for its outputs. A change to that revision or the metadata model prevents later use of the saved values.

Each database step locks the run and checks the job lease, node and iteration. It commits the changes, step history, continuation and next queued work together. A stale ticket cannot repeat a completed step. A rejected command rolls back its changes before recording failure. Earlier completed steps remain committed.

HTTP steps record `sending` before leaving the transaction. The receiver must deduplicate on the delivery ID formed from run, node and iteration. A lost acknowledgment can repeat a successful remote call. History distinguishes `delivered`, definitive failure and `unknown`. An uncertain result schedules a delayed attempt with the same ID, up to eight attempts before manual retry. Cancelling a run cannot recall an in-flight call. A late outcome remains visible without resuming the run.

For explicit compensation, set `compensation` to an object-scoped process with no parameters. Cancellation starts that pinned process if a command committed or a delivery was confirmed in the run tree before cancellation. Its ID appears in cancellation history. It is an independent action whose result must be checked. Cancellation alone never rolls back a completed external effect.
