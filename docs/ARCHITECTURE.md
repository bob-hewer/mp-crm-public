# MP CRM Architecture

MP CRM is a metadata-driven application. Factory and custom objects share record, relation, access and presentation mechanisms. Factory features such as identity, tasks and resource planning add domain rules to those mechanisms. [Product requirements](REQUIREMENTS.md) and the [roadmap](ROADMAP.md) describe the intended behavior and direction. The documents below describe the current implementation.

## Runtime Boundaries

The Go backend serves operator commands over a local Unix socket. Service modules own their Cobra command factories. App builds a lightweight client tree or, on foreground startup, constructs the services and owns their lifetime. In the [Go development container](../mp-backend/README.md#development-container), the Go service is named `server`. PostgreSQL (`db`) and Redis (`redis`) run in separate containers. The one-shot `install` service verifies startup.

The Go [server startup](../mp-backend/README.md#server-configuration-and-http) opens authenticated PostgreSQL and Redis clients and a separate TCP HTTP listener. The `api` package owns HTTP. Operator commands stay on the private Unix socket. The TCP listener currently has no application routes.

### Python/Vue release stack

The [Vue application](../app/client/src/bootstrap/main.ts) uses typed HTTP adapters for server state. The [Caddy web service](architecture/API.md#browser-entry-point) serves the built application and forwards API traffic to the backend. The [FastAPI process](../app/server/src/mp_crm/bootstrap/application.py) mounts HTTP and live routes and assembles application services. The services own permissions and domain commands, while persistence adapters and database constraints enforce storage and transaction contracts.

PostgreSQL is the authoritative store for application state, including durable jobs. The [worker entry point](../app/server/src/mp_crm/bootstrap/worker_cli.py) consumes committed work through the same application contracts. Runtime processes can delegate privileged configuration and restore activity to separately configured hosts. Redis can accelerate prepared reads, and file content uses private storage configured for the deployment. See [operations](OPERATIONS.md) for topology and service management.

The interactive installers prepare an isolated Compose project. Compose gates application and worker startup on the one-shot installer and application readiness. One ordinary PostgreSQL owner serves the installer, application and worker. The application handles authorized configuration publication and archive import on that connection. The [deployment bundle](RELEASING.md#building-release-artifacts) records the verified image digest, and the operator selects version tags in `.env`. See [operation and recovery](OPERATIONS.md) for the responsibilities of the installer and the operator.

[Factory resources](../app/resources) ship with the application. An installation owns its applied metadata configuration and user data. The model crosses process and client boundaries through revision-aware projections.

## Data Model and Configuration

- [METADATA](architecture/METADATA.md) — metadata model, object definitions, identifiers, system resources, and registry.
- [CONFIGURATION](architecture/CONFIGURATION.md) — configuration sources, editing, validation, publication, and revision management.
- [SCHEMA](architecture/SCHEMA.md) — physical database structure, schema generation and evolution, indexes, and migrations.
- [FIELDS](architecture/FIELDS.md) — field types, value formats, settings, default values, and conversions.
- [FIELD_RULES](architecture/FIELD_RULES.md) — conditional visibility, requiredness, editability, and validation of proposed record values against related fields.
- [OPTIONS](architecture/OPTIONS.md) — option lists, catalogs, option sources, and availability rules.
- [RELATIONS](architecture/RELATIONS.md) — relation types, cardinality, inverse and polymorphic relations, and relation mutations.
- [RECORDS](architecture/RECORDS.md) — record creation, modification, deletion, restoration, and lifecycle.
- [QUERIES](architecture/QUERIES.md) — record retrieval, filtering, search, sorting, pagination, projections, and data hydration.
- [CALCULATIONS](architecture/CALCULATIONS.md) — formulas, lookups, rollups, expression typing, dependencies, and recalculation.
- [RECORD_EXCHANGE](architecture/RECORD_EXCHANGE.md) — record data import, export, and transformation.
- [CONFIGURATION_TRANSFER](architecture/CONFIGURATION_TRANSFER.md) — configuration archives, application-level data transfer, and restoration.

## Identity and Access Control

- [IDENTITY](architecture/IDENTITY.md) — users, accounts, invitations, profiles, and virtual identities.
- [AUTHENTICATION](architecture/AUTHENTICATION.md) — authentication, passwords, sessions, tokens, API keys, and request protection.
- [ACL](architecture/ACL.md) — roles, groups, access policies, record ownership, and authorization of operations on objects, records, fields, and actions.

## Cross-Cutting Mechanisms

- [TRANSACTIONS](architecture/TRANSACTIONS.md) — transaction boundaries, Unit of Work, locking, concurrency, and command idempotency.
- [AUDIT](architecture/AUDIT.md) — change tracking, execution context, authorship, and operation history.
- [JOBS](architecture/JOBS.md) — background jobs, queues, workers, retries, and execution recovery.
- [CACHE](architecture/CACHE.md) — server-side caching, Redis, cache keys, revisions, and cache refresh mechanisms.
- [LIVE_UPDATES](architecture/LIVE_UPDATES.md) — change events, subscriptions, WebSocket communication, and client-side data invalidation.
- [API](architecture/API.md) — HTTP contracts, request and response formats, error handling, and OpenAPI.
- [INTEGRATIONS](architecture/INTEGRATIONS.md) — external integrations, event subscriptions, webhooks, and event delivery.
- [LOCALIZATION](architecture/LOCALIZATION.md) — localization of the user interface and custom resources, translation storage, and key resolution.

## Business Processes and Automation

- [WORKFLOWS](architecture/WORKFLOWS.md) — workflow graph definitions, nodes, triggers, expressions, data bindings, validation, and publication.
- [WORKFLOW_EXECUTION](architecture/WORKFLOW_EXECUTION.md) — graph execution, checkpoints, execution context, nested calls, timers, and human-in-the-loop interactions.
- [ACTIONS](architecture/ACTIONS.md) — custom actions, scopes, placement, parameters, and invocation.
- [PIPELINES](architecture/PIPELINES.md) — stage models, transitions, conditions, transition effects, and history.

## Client Architecture and User Interface

- [CLIENT_RUNTIME](architecture/CLIENT_RUNTIME.md) — client application composition, dependency injection, state management, and server-state management.
- [UI_COMPONENTS](architecture/UI_COMPONENTS.md) — the field-by-field Nuxt UI reference, editing states, placement of actions, menus, source contexts, icons and pointer interactions.
- [NAVIGATION](architecture/NAVIGATION.md) — application shell, routing, menus, sidebar navigation, and breadcrumbs.
- [LAYOUTS](architecture/LAYOUTS.md) — layout model, widgets, sections, layout editor, geometry, and rendering.
- [RECORD_CARDS](architecture/RECORD_CARDS.md) — record cards, creation, inline editing, drafts, panels, and dialogs.
- [RECORD_VIEWS](architecture/RECORD_VIEWS.md) — shared record view mechanisms, view switching, data preparation, and reuse.
- [TABLES](architecture/TABLES.md) — tables, mini-tables, columns, record selection, and table editing.
- [KANBAN](architecture/KANBAN.md) — grouping, columns, card ordering, movement, and conflict handling.
- [CALENDAR](architecture/CALENDAR.md) — calendar projections, field mappings, events, movement, and the global calendar.
- [ANALYTICS](architecture/ANALYTICS.md) — dashboards, analytical widgets, aggregates, metrics, and filter scopes.
- [PREFERENCES](architecture/PREFERENCES.md) — user preferences, preference scopes, storage, and application.

## Tasks and Planning

- [TASKS](architecture/TASKS.md) — task model, lists, folders, subtasks, boards, distribution, and CRM relationships.
- [TASK_PLANNING](architecture/TASK_PLANNING.md) — deadlines, schedules, task dependencies, recurrence, reminders, and Gantt charts.
- [RESOURCE_PLANNING](architecture/RESOURCE_PLANNING.md) — resources, reservations, occupancy, working hours, resource utilization, and scheduling conflicts.

## Collaboration

- [COLLABORATION](architecture/COLLABORATION.md) — comments, discussions, and user collaboration in the context of records.
- [FILES](architecture/FILES.md) — file storage, attachments, uploads, retrieval, bindings, and cleanup.
- [NOTIFICATIONS](architecture/NOTIFICATIONS.md) — notifications, categories, delivery, read state, and Web Push.
