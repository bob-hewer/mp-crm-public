<p align="right">
  <i>The world doesn't need another CRM</i><br>
  — Somebody
</p>

# MP CRM

**Contents**

- [In the beninging](#in-the-beninging)
- [So, what is MP CRM?](#so-what-is-mp-crm)
- [Features](#features)
- [Project Status](#project-status)
- [Quick start](#quick-start)
  - [Production Setup](#production-setup)
  - [Development setup](#development-setup)
- [Disposable test stands](#disposable-test-stands)
- [Technology Stack](#technology-stack)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [License](#license)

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

## Quick start

For the Go and React rewrite on this branch, see the [runtime architecture](docs/ARCHITECTURE.md#go-and-react-development-stack). To run it, follow the [development container guide](mp-backend/README.md#development-container) and [frontend guide](mp-frontend/README.md). GitHub Actions also builds a [standalone Go preview](docs/RELEASING.md#go-backend-preview) for testing on Linux.
The installer, pnpm workflow and disposable test stands below use the Python/Vue stack. To run them, use a matching release checkout or the [Python/Vue Compose files at revision `8dbd771`](https://github.com/bob-hewer/mp-crm-public/tree/8dbd7711059ae37a399c4428dd57ba1517c5ffee).

### Production Setup

For an existing `0.1.0-alpha.1` or `0.1.0-alpha.2` installation, read the
[legacy upgrade instructions](docs/OPERATIONS.md#upgrading-from-alpha1-or-alpha2)
before applying the maintained Compose deployment.

Run the following command:

```bash
curl -fsSL https://raw.githubusercontent.com/bob-hewer/\
mp-crm-public/main/deploy/install-prod.sh | bash
```

The interactive installer prepares the infrastructure, installs a published release or builds from source, configures the instance, and starts the services. For a fresh installation using the maintained deployment, open the site in your browser to register the first administrator. See [Creating the first administrator](docs/OPERATIONS.md#creating-the-first-administrator).

The installer supports both bundled infrastructure and existing PostgreSQL, Redis, reverse proxy, and S3-compatible storage services.

Prefer configuring Docker Compose yourself? Download the deployment archive from [GitHub Releases](https://github.com/bob-hewer/mp-crm-public/releases), copy its `.env.example` to `.env`, and follow the included installation guide.

See the [Operations Guide](docs/OPERATIONS.md) for additional deployment options.

To test a specific source branch with its matching installer, see
[Installing from a branch](docs/OPERATIONS.md#installing-from-a-branch).

### Development setup

#### 1. Prepare the development environment

For a new checkout:

```bash
curl -fsSL https://raw.githubusercontent.com/bob-hewer/\
mp-crm-public/main/deploy/install-dev.sh | bash
```

For an existing local checkout:

```bash
bash deploy/install-dev.sh
```

For a specific remote branch, use the
[documented `--branch` option](docs/OPERATIONS.md#installing-from-a-branch).
Without this option, the installer offers a branch menu for new checkouts.

The installer checks and prepares Git, Docker, Docker Compose, Node.js, pnpm, Python, uv, and the required system dependencies. It can clone a repository or use an existing checkout, and optionally configure a local development instance.

It does not build or start the application.

Open a new Bash terminal if the installation changed your PATH, then navigate to the repository root.

#### 2. Install project dependencies

```bash
pnpm setup:dev
```

Installs the locked project dependencies, prepares the Python virtual environment, and generates the required UI resources for development, linting, type checking, and testing.

Run this command again when switching to a branch with different dependencies.

#### 3. Start the development stack

```bash
pnpm dev
```

Builds the development image, initializes the instance on its first launch, and starts the application, database, backend services, configured cache, and Vite development server.

Frontend source changes are reflected through hot module replacement.

#### 4. Stop the development stack

```bash
pnpm dev:down
```

Stops the development instance without deleting its data or configuration.

#### 5. Rebuild the development stack

```bash
pnpm dev:reload
```

Rebuilds the image and restarts the development services with their existing data. The command takes no backup. Use it after changing backend code or other image build inputs.

#### 6. Check your changes

```bash
pnpm lint
pnpm typecheck
pnpm format:check
pnpm test
```

Runs static analysis, type checking, formatting checks, and local tests.

See the [Development Guide](docs/DEVELOPMENT.md) and [Testing Guide](docs/TESTING.md) for additional commands and development conventions.

## Disposable test stands

Build and launch an isolated, production-like test stand from the current local working tree, including uncommitted source changes:

```bash
bash scripts/dev/test-up.sh
```

Each test stand has its own database, configuration, file storage, network, credentials, and web port. An existing development instance is not required.

List existing test stands:

```bash
bash scripts/dev/test-down.sh --list
```

Select and completely destroy a test stand:

```bash
bash scripts/dev/test-down.sh
```

> **WARNING: These are disposable test stands.** Destroying a stand permanently deletes its containers, dedicated image, network, volumes, database, configuration, attachments, and stored credentials. All data within the selected stand is lost.

Your source code, other instances, shared base images, and build cache are preserved.

## Technology Stack

### Go and React development stack

The rewrite uses Go, PostgreSQL and Redis behind Caddy. Its React and TypeScript client runs from source with Vite on Node.js. See the [runtime architecture](docs/ARCHITECTURE.md#go-and-react-development-stack) for the service boundaries and the [React client stack](docs/architecture/CLIENT_RUNTIME.md#react-development-client) for the libraries in use and those available for new screens. This checkout has no React production deployment.

### Python/Vue release stack

- **Frontend:** Vue, TypeScript, Vite, Vue Router, Pinia, TanStack Vue Query.
- **UI:** Nuxt UI, Reka UI, Tailwind CSS, Tabler Icons, Iconify.
- **Editors:** Tiptap, CodeMirror, Vue Flow.
- **Scheduling and planning:** FullCalendar Scheduler, Vue Gantt, Temporal.
- **Data processing:** Zod, ExcelJS Community, Papa Parse, libphonenumber-js.
- **Backend:** Python, FastAPI, Starlette, Uvicorn, Dishka, Pydantic, SQLAlchemy, Psycopg.
- **Storage:** PostgreSQL, Redis for caching, local and S3-compatible file storage.
- **Infrastructure:** Docker, Docker Compose, Caddy.
- **Development tools:** Node.js, pnpm, uv, Ruff, Pyright, ESLint, Prettier.
- **Testing:** pytest, Vitest, Vue Test Utils, Happy DOM, Playwright.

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
