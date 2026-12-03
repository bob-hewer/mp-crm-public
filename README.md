<p align="right">
  <i>The world doestn't need another CRM</i><br>
  — Somebody
</p>

# MP CRM

**An open-source, configurable business management platform.**

MP CRM brings business data, tasks, resources, and business processes together in a unified system that can be adapted to individual organizational needs.

Unlike traditional CRM systems, MP CRM is not limited to a predefined business model. Users can define their own data structures, configure user interfaces, establish business rules, and automate workflows.

The platform is evolving towards a general-purpose no-code and low-code environment for building business applications.

## Features

- **Data modeling** — custom objects, fields, relations, and option catalogs.
- **Interface customization** — configurable record cards, layouts, tables, Kanban boards, and calendars.
- **Automation** — visual workflow editor, triggers, actions, conditions, and pipelines.
- **Calculations** — formulas, lookups, and data aggregation.
- **Task management** — lists, projects, schedules, and reminders.
- **Resource planning** — booking, allocation, and availability management.
- **Analytics** — configurable metrics, charts, and analytical views.
- **Collaboration** — comments, attachments, notifications, and real-time updates.
- **Access control** — configurable roles and granular data access permissions.
- **Integrations** — API, webhooks, and connectivity with external systems.
- **Data management** — import, export, backup, and restoration.

## Project Status

MP CRM is in the early stages of open-source development.

Pre-release versions are intended for evaluation, testing, and feedback. The architecture, functionality, and programming interfaces may change before the first stable release.

## Installation

MP CRM is designed for self-hosted deployment using Docker Compose.

The following deployment options are supported:

- Production deployment using published container images.
- Production deployment built from source.
- Development deployment on a local machine or remote server.

Both containerized and external PostgreSQL and Redis instances are supported.

The primary supported environments are Linux and Windows with WSL 2.

For detailed installation and administration instructions, see the [Operations Guide](docs/OPERATIONS.md).

## Technology Stack

- **Frontend:** Vue, TypeScript, Vite, Nuxt UI.
- **Backend:** Python, FastAPI, SQLAlchemy.
- **Database:** PostgreSQL.
- **Caching:** Redis.
- **Deployment:** Docker Compose.

## Documentation

| Document | Description |
|---|---|
| [Requirements](docs/REQUIREMENTS.md) | Product vision and requirements |
| [Architecture](docs/ARCHITECTURE.md) | System architecture and internal mechanisms |
| [Development](docs/DEVELOPMENT.md) | Development guide |
| [Operations](docs/OPERATIONS.md) | Installation and administration |
| [Testing](docs/TESTING.md) | Testing strategy and requirements |
| [Releasing](docs/RELEASING.md) | Versioning and release management |
| [Roadmap](docs/ROADMAP.md) | Product development directions |
| [Changelog](CHANGELOG.md) | Version history |

## Contributing

Suggestions, bug reports, and contributions to the project are welcome.

Before contributing, please review the [Contribution Guidelines](CONTRIBUTING.md).

To report security vulnerabilities, follow the procedures described in the [Security Policy](SECURITY.md).

## License

MP CRM is licensed under the GNU Affero General Public License v3.0.

See the [LICENSE](LICENSE) file for the full license text.