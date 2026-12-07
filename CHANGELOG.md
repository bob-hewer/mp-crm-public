# Changelog

## Unreleased

### Fixed

- Show monthly task charts at their intended height and keep chart tooltips within compact widgets.

## 0.1.0-alpha.1

Initial public experimental release of MP CRM.

### Application

- Configurable objects, fields, relations, option catalogs, and metadata-driven interfaces.
- Custom record layouts, tables, Kanban boards, calendars, and resource planning.
- Task management, task boards, scheduling, and dependencies.
- Visual workflows, pipelines, formulas, lookups, and aggregation.
- Configurable roles, access policies, authentication, and API access.
- Comments, attachments, notifications, and real-time updates.
- Record import and export, configuration transfer, backups, and restoration.
- English and Russian interfaces.

### Installation and operations

- Interactive production and development installers for Linux and WSL 2.
- Installation from published Docker images or source code.
- Bundled PostgreSQL, Redis, and Caddy, with support for existing external services.
- Separate database roles for runtime, publication, and recovery.
- Built-in HTTPS or an existing reverse proxy, including shared Docker networks.
- Local attachment storage or external S3-compatible storage.
- Source-free manual Docker Compose installation using a verified deployment archive.
- Version-specific deployment files and immutable image references.
- Installation, upgrade, backup, and recovery tools.

### Development

- Locked frontend and backend dependencies and consistent runtime versions.
- Separate development environment preparation, dependency setup, and application startup.
- Hot module replacement and development stack rebuilding.
- Isolated disposable test stands with independent databases, storage, and credentials.
- Automated source, browser, integration, deployment, and release verification.

### Fixed

- A backward adjustment of the system clock no longer causes the interface to discard clicks.
- Opening a rich-text field whose document ends in a code block no longer saves a new record revision before the user edits it.
- Calendar queries reuse matching paginated record projections and honor the selected fields.
- Publishing custom email and phone fields on users applies their configured length and collection constraints.
- Record cards retain their summary header while scrolling. Nested layout dialogs accept field selections and new fields, and multi-field groups can be published with valid dimensions.
- After a validation error, a record form keeps a section closed when the user collapses it. A new save attempt opens sections that still need attention.
- Dependency compatibility, request validation, and deployment reliability improvements.

### Compatibility and limitations

This release establishes the public database and release history. Install it
into a clean database. Direct upgrades from earlier private development
installations are not supported.

MP CRM is experimental software. Features and configuration contracts may
change before the first stable release. Keep independent backups of important
data.

See the [Operations Guide](docs/OPERATIONS.md) for installation, deployment,
and recovery procedures.
