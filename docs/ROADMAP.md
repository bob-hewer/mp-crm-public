# MP CRM Roadmap

## Preparing for Public Beta

- Stabilize existing capabilities and resolve critical defects.
- Improve the architecture, documentation, test coverage, and release automation.
- Extend the [backend preview](RELEASING.md#go-backend-preview) into an installable release. Verify upgrades, failed upgrades and full recovery of an installation in an empty environment.
- Extend [isolated recovery checks](OPERATIONS.md#backup-and-recovery) to cover queued jobs and workflows waiting for input. Keep file storage independent of CRM backups.

## Platform Development

- Connect [versioned layouts](architecture/LAYOUTS.md) to a visual editor and configurable navigation.
- Support portable export and import of selected configuration and data with a preview of dependencies, identity mappings and conflicts. The current [version 1 ZIP reader](architecture/GO_LEGACY_IMPORT.md) covers selected imports.
- Extend metadata configuration, automation, expressions, and calculations.
- Improve task management, resource planning, and business processes.
- Add management of additional system administrators, including their identity
  and conflict handling during archive restore.
- Improve the interface, mobile interaction, performance, and reliability.

## Communications

- Shared and personal inboxes, with communications linked to records and business processes.
- Messaging integrations, message templates, and communication automation.

## Application Capabilities

- Document and template design, with document generation from records.
- Public forms that collect data and start business processes.
- Expanded import, update, and duplicate handling.
- Ready-to-use configurations for different workflows.

## Integrations and Extensibility

- Expand public API and external integration capabilities.
- Extend no-code and low-code tools.
- Document programming interfaces for extensions and application modules.
- Enable specialized capabilities through extensions to the platform.

## Stable Release

Version `1.0.0` marks the end of public beta and the intended maturity milestone for the product, architecture, documentation, and operations.

GitHub Issues tracks specific defects, tasks, and proposals. GitHub Discussions is the place to discuss ideas before turning them into work. Priorities may change as the project gathers feedback and identifies new requirements.
