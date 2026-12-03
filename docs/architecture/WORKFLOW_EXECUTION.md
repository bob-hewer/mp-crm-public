# Workflow Execution

The [run starter](../../app/server/src/mp_crm/core/workflows/run_starter.py) binds an invocation to its definition version, input and authority. The [execution machine](../../app/server/src/mp_crm/core/workflows/machine.py) persists the state required to resume, including step outputs and nested frames. Limits bound graph traversal and calls.

Execution effects enter the normal record, task and relation command paths. A workflow waiting for a timer, external HTTP effect or human task can yield worker capacity and resume from a checkpoint. Timing and human response contracts are implemented in [timers](../../app/server/src/mp_crm/core/workflows/timers.py) and [human tasks](../../app/server/src/mp_crm/core/workflows/human.py). Authorization and version checks also apply when a pending interaction is resolved.

The PostgreSQL execution store and [jobs](JOBS.md) own durability, attempt leases and wakeups. Operational views expose summaries separately from retained step and attempt details.
