# Changelog

## Unreleased

### Added

- Interactive development and production installation on Linux and WSL 2, with keyboard menus in English and Russian, branch and release selection, bundled PostgreSQL and Redis, one-time administrator credentials, optional S3 attachments and verified, source-free release upgrades.

### Fixed

- A backward adjustment of the system clock no longer causes the interface to discard clicks.
- Opening a rich-text field whose document ends in a code block no longer saves a new record revision before the user edits it.
- Calendar queries now reuse matching paginated record projections and honor the selected fields.
- Publishing custom email and phone fields on users applies their configured length and collection constraints.
- Record cards retain their summary header while scrolling. Nested layout dialogs accept field selections and new fields, and multi-field groups can be published with valid dimensions.
- After a validation error, a record form keeps a section closed when the user collapses it. A new save attempt opens sections that still need attention.

## 0.1.0-alpha.1

Initial experimental release of the independent MP CRM project.

- Configurable records, relations, access policies, layouts, and record views.
- Tasks, calendar, resource planning, calculations, and workflow execution.
- Record import and export, configuration transfer, and installation backups.
- Self-hosted installation with PostgreSQL and optional Redis. See [Operations](docs/OPERATIONS.md) for deployment and recovery.

This release is the starting point for the public database and release history. The public installer accepts a clean database or a supported installation from that history.
