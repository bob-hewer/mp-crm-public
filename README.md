<p align="right">
  <i>The world doesn't need another CRM</i><br>
  — Somebody
</p>

# MP CRM

## In the beninging

I'm a music producer and arranger by profession, but oddly enough, a significant part of my work has nothing to do with music. It's about managing time, projects, clients, and a bit of finances. I spent about a year and a half looking for a system that would bring all of this together in one place. I tried a bunch of paid, free and open-source solutions, low-code and no-code platforms - and none of them met what seemed like fairly basic requirements. They all had their pros, but the cons and missing features outweighed them. Or maybe what seemed basic to me wasn't actually all that obvious. If I could combine them all, they'd cover everything I needed, but alas.

That's how I got the idea to build my own CRM, complete with blackjack and flexible configuration. The only problem is that I know a thing or two about programming, but only at a very superficial level. I do know what I want, though, so... I vibecoded it.

There's still plenty of work to do, but I can already use it for my small business, and I'll keep developing the project. And since I'm doing it anyway, why not open-source it? Maybe someone else will find it useful.

## So, what is MP CRM?

Despite the name, it's not necessarily a CRM. Or rather, it doesn't have to be one.

The idea is to give you a set of building blocks instead of a predefined way of running your business. You decide what kind of data you want to store, how it relates to other data, what your interfaces look like, and how things should work.

It could be a CRM, a project management system, a resource planner, or something entirely different. The goal is to let you build the system around your workflow, not the other way around.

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

It's alive. I'm using it. It even works most of the time.

That said, MP CRM is still in alpha. Expect bugs, missing features, questionable design decisions, and breaking changes. Things may change quite a bit before the first stable release.

Feedback, bug reports, and suggestions are very much appreciated.

## Installation

Run either installer from a Bash terminal on Linux or inside Ubuntu on WSL 2. You need curl, access to a Linux Docker Engine with Compose, and permission to install any missing host packages. Docker Desktop users can enable WSL integration for their Ubuntu distribution.

**Production** installs a published image and its matching management files. Choose a release with an image for your Docker platform, or build from source.

```bash
curl -fsSL https://raw.githubusercontent.com/bob-hewer/mp-crm-public/main/deploy/install-prod.sh | bash
```

**Development** clones a branch (default `develop`) and starts the application with Vite for local or remote development.

```bash
curl -fsSL https://raw.githubusercontent.com/bob-hewer/mp-crm-public/main/deploy/install-dev.sh | bash
```

Use the arrow keys and Enter to choose the language, installation source and version. The wizard defaults to English and also supports Russian. You can enter a branch, tag or release version outside the suggested list. A default installation includes PostgreSQL, Redis and local file storage. Enter a domain for HTTPS or accept localhost for local use. Production defaults to the latest stable release when available. Choose an exact version for a public beta. During the alpha stage you may find only previews. Select an exact preview explicitly or build from source.

To inspect the entry point first, download it and open it before running it. Substitute `install-dev.sh` for the development installer.

```bash
curl -fsSLO https://raw.githubusercontent.com/bob-hewer/mp-crm-public/main/deploy/install-prod.sh
less install-prod.sh
bash install-prod.sh
```

See the [Operations Guide](docs/OPERATIONS.md) for the setup choices, service requirements and recovery procedures.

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

As you may have gathered from the introduction, I'm not a professional software developer. So if you are one and something in the code makes you question my sanity, feel free to help make it better.

Suggestions, bug reports, and contributions are welcome.

Please take a look at the [Contribution Guidelines](CONTRIBUTING.md) before getting started.

For security-related issues, see the [Security Policy](SECURITY.md).

## License

MP CRM is licensed under the GNU Affero General Public License v3.0.

See the [LICENSE](LICENSE) file for the full license text.
