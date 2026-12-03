# Pipelines

The [pipeline model](../../app/server/src/mp_crm/pipelines/models.py) defines stages and transition configuration for a record object. Stages are exposed to consumers through the pipeline option source. The [administration routes](../../app/server/src/mp_crm/api/pipeline_routes.py) support settings, activation and the record-scoped projection.

The [runtime](../../app/server/src/mp_crm/pipelines/runtime.py) evaluates transition availability against the record and configured checks. Stage changes use authorized record commands and can request transition inputs or apply configured [effects](../../app/server/src/mp_crm/pipelines/effects.py). State and transition history back the current-stage and metrics projections.

Cards, kanban and API commands should consume the shared transition contract. View-specific movement cannot substitute for authorization and transition enforcement. Use [configuration publication](CONFIGURATION.md) to evolve the stage model.
