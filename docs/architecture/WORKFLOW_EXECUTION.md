# Workflow Execution

The [run starter](../../app/server/src/mp_crm/core/workflows/run_starter.py) binds an invocation to its definition version, input and authority. The [execution machine](../../app/server/src/mp_crm/core/workflows/machine.py) persists the state required to resume, including step outputs and nested frames. Limits bound graph traversal and calls.

Execution effects enter the normal record, task and relation command paths. A workflow waiting for a timer, external HTTP effect or human task can yield worker capacity and resume from a checkpoint. Timing and human response contracts are implemented in [timers](../../app/server/src/mp_crm/core/workflows/timers.py) and [human tasks](../../app/server/src/mp_crm/core/workflows/human.py). Authorization and version checks also apply when a pending interaction is resolved.

The PostgreSQL execution store and [jobs](JOBS.md) own durability, attempt leases and wakeups. Operational views expose summaries separately from retained step and attempt details.

## Manual invocation inputs

`POST /api/workflows/{workflow_id}/invoke` accepts literal JSON values in `inputs` and optional explicit expression and template bindings in `inputBindings`. The parameter names must be distinct across the two objects. The workflow interpreter evaluates these bindings as constants before creating the run. The resulting values become the run's `input` and are stored with its checkpoint. The original bindings participate in the idempotency fingerprint, and invocations using only `inputs` keep their existing fingerprint.

Manual input bindings use strict arithmetic. Null operands count as zero in arithmetic and empty text in concatenation. A zero or null divisor rejects the invocation before a run is created. Published node expressions use the semantics encoded in their version's bindings, so a newer publication leaves queued and waiting runs on their original rules. See [calculation profiles](CALCULATIONS.md#consumers-and-compatibility).
