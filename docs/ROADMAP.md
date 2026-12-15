# MP CRM Roadmap

## Preparing for Public Beta

- Stabilize existing capabilities and resolve critical defects.
- Improve the architecture, documentation, test coverage, and release automation.
- Qualify the [application archive](RELEASING.md#application-image-and-deployment-archive) against a compatible earlier release. Verify upgrades, failed upgrades and full recovery of an installation in an empty environment.
- Extend [isolated recovery checks](OPERATIONS.md#backup-and-recovery) to cover queued jobs and workflows waiting for input. Keep file storage independent of CRM backups.

## Platform Development

- Extend [card layout editing](architecture/LAYOUTS.md) to more surfaces and support configurable navigation.
- Extend the [portable object and record package](architecture/RECORD_EXCHANGE.md#portable-configuration) to additional kinds of configuration. The [version 1 ZIP reader](architecture/GO_LEGACY_IMPORT.md) remains available for earlier exports.
- Extend metadata configuration and automation.
- Evaluate formula extensions in this order.
  1. Compare text and Boolean values in `IF` and select the first nonempty value with `COALESCE`, preserving zero and false.
  2. Filter the rows included in a rollup, for example to sum only paid invoices.
  3. Construct dates, calculate day differences and shift dates by days or months. Define the working calendar before adding business-day functions.
  4. Trim text, change case, measure length and extract prefixes and suffixes consistently for Unicode input.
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
