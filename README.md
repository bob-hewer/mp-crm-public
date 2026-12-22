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
  - [Production installation](#production-installation)
  - [Development setup](#development-setup)
  - [Storybook](#storybook)
  - [Standalone backend preview](#standalone-backend-preview)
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

Sign in to enter the workspace in English or Russian. The [React client](mp-frontend/README.md) builds the menu from the objects available to your account. On a new installation, an administrator can create an object, add fields and publish the configuration from settings. Open the object to create a record or choose an existing row. Use [Storybook](#storybook) to explore components with sample data.

The Go backend exposes the following capabilities through its APIs. The links describe the request formats, permissions and current limits.

| Area | Available capabilities |
| --- | --- |
| [Data modeling](docs/architecture/GO_METADATA.md) | Define objects, typed fields, options, relations and indexes. Extend the factory definitions with instance-specific files. |
| [Records](docs/architecture/RECORDS.md) | Create and edit records, work on related records in a draft, preview changes and submit a group of edits together. |
| [Browser editors](docs/architecture/LAYOUTS.md) | Arrange fields and related tables on the card. Write rich descriptions, track checklist items and [preview calculations](docs/architecture/CALCULATIONS.md#live-card-results) while editing. [Check edits](docs/architecture/FIELD_VALUES_GO.md#browser-editor) to a record, a private draft or a relation before saving. |
| [Queries](docs/architecture/QUERY_API_GO.md) | Select fields, filter, sort and page through records. Read related values, calculations, lookups and rollups. |
| [Live records](docs/architecture/LIVE_UPDATES.md#live-pages) | Receive a saved card or a window of table rows over WebSocket. Change visible fields and rows on the same connection. |
| [Access control](docs/architecture/ACL.md) | Assign roles, restrict rows and individual fields, and control access to protected values for users and integrations. |
| [Views](docs/architecture/GO_PRESENTATION.md) | Request the data behind lists, boards and calendars, including grouped results and totals. Set [Kanban rules](docs/architecture/GO_PRESENTATION.md#column-conditions) for field values, pipeline stages and task columns. |
| [Tasks](docs/architecture/GO_TASKS.md) and [planning](docs/architecture/GO_RESOURCES.md) | Organize work in lists and boards, assign tasks, define resource availability and schedule bookings. |
| [Pipelines](docs/architecture/GO_PIPELINES.md) and [workflows](docs/architecture/GO_WORKFLOWS.md) | Define permitted stage transitions, publish a process and run it from an action or a trigger. |
| [Collaboration](docs/architecture/GO_COLLABORATION.md) | Read and post comments, track updates and access [record history](docs/architecture/GO_HISTORY.md). |
| [Files](docs/architecture/GO_STORAGE.md) | Store attachments and [record images](docs/architecture/GO_IMAGES.md) locally or through configured providers. Choose a primary and optional replica for each purpose. |
| [Data exchange](docs/architecture/RECORD_EXCHANGE.md) | Preview and import new rows from CSV or XLSX, export selected records and [import selected sections or migrate a version 1 ZIP to a fresh installation](docs/architecture/GO_LEGACY_IMPORT.md). |
| [Background jobs](docs/architecture/GO_JOBS_API.md) | Submit bulk operations, follow progress, retrieve results and manage queue schedules. |
| [Integrations](docs/architecture/GO_OPENAPI.md) | Discover the operations available to an API key through OpenAPI and configure [webhooks](docs/architecture/GO_WEBHOOKS.md). |

## Project Status

This branch is under active development. The [connected application](docs/architecture/CLIENT_RUNTIME.md#entry-and-navigation) signs you in automatically after first administrator setup or registration by invitation. You can choose **Remember me** on either registration form or at sign-in. Open the account button at the bottom of the sidebar to see your profile or sign out. Administrators can use **Layout settings** there to edit the [shared CRM menu](docs/architecture/NAVIGATION.md#shared-crm-menu) and [record cards](docs/architecture/LAYOUTS.md#editing-a-card) in place. The application syncs explicit language and theme choices after sign-in.

The [workspace](docs/architecture/NAVIGATION.md) connects tables, cards, drafts, saved views, trash, import, export and personal search to Go. [Live records](docs/architecture/CLIENT_RUNTIME.md#live-records-in-react) support WebSocket updates and queued edits. Open a table record from its title or double-click a supported cell to edit it in place. To group records by a single-select field, choose **Add → Kanban** in the tab menu. You can [define the field there](docs/architecture/RECORD_VIEWS.md#kanban) if you have permission to edit the object.

[Tasks](docs/architecture/GO_TASKS.md#browser-workspace) use the same card editor as other records. A list can own several boards. Built-in filters such as **Today** can group tasks by weekday or assignee without moving them between boards. The [workflow editor](docs/architecture/GO_WORKFLOWS.md#editing-and-running-in-the-browser) supports loops, parallel branches, subprocesses and human decisions. You can save an unfinished graph and validate it at publication.

The [component catalog](mp-frontend/README.md#component-previews) provides interactive examples with local data. The object and policy editors cover a subset of the administration API.

Use the [browser API](docs/ARCHITECTURE.md#browser-and-integration-api-contracts) for client work and the [integration API](docs/architecture/GO_OPENAPI.md) for external systems. Check the [alpha.3 integration changes](CHANGELOG.md#breaking-changes-and-upgrade-notes) before updating older clients that use tags, task descriptions or pipelines.

The branch builds a full application image and a separate Linux backend preview. Use an isolated installation with test data. Before [updating from alpha.3, alpha.4 or alpha.5](deploy/INSTALL.md#update-to-alpha6), review the [alpha.6 release notes](CHANGELOG.md#010-alpha6) and back up the installation and file stores. Upgrades from alpha.3 and alpha.4 also run the alpha.5 migration. If you rely on [pipeline stage exit conditions](docs/OPERATIONS.md#kanban-and-saved-views), check them before starting the new version. See the [roadmap](docs/ROADMAP.md) for planned capabilities.

## Quick start

### Production installation

Run this command in an interactive terminal and follow the [installer prompts](deploy/INSTALL.md#interactive-installation).

```bash
curl -fsSL \
  https://raw.githubusercontent.com/bob-hewer/mp-crm-public/main/deploy/install-prod.sh \
  | bash
```

The production installer creates `data/` beside `compose.yaml`. For an existing installation with Docker volumes, follow the [one-time transfer procedure](deploy/INSTALL.md#move-existing-docker-volumes-into-data).

### Development setup

Use Linux or WSL with Bash, GNU core utilities, Docker Engine and Docker Compose v2.24.4 or newer. The first build downloads images and dependencies. Docker supplies the Go and React toolchains, PostgreSQL, Redis and Caddy.

1. From a fresh checkout, copy [.env.example](.env.example) to `.env` in the repository root. Preserve any existing settings. Restrict access with `chmod 600 .env`.
2. Set private nonempty `DB_PASSWORD` and `REDIS_PASSWORD` values. Add a unique `COMPOSE_PROJECT_NAME` for this installation. Use a separate checkout for each project because files under `mpcrm-data/` belong to that checkout.
3. Choose an available loopback `HTTP_PORT` (default `3200`). Set `POSTGRES_PORT=0` and `REDIS_PUBLISH_PORT=0` for Docker-assigned database ports. Keep the internal service names and ports from the example.
4. Start the project from the repository root and check the installation result.

```bash
bash scripts/dev/test-up.sh --build
docker compose wait install
docker compose ps -a
docker compose exec -T server mpcrm status
```

Expect `install` to exit with code 0, the other five services to be healthy and the application state to be `ready`. The development installer requests pending migrations through the CLI. If setup fails, inspect `docker compose logs install server db redis web proxy` and the [installation diagnostics](docs/OPERATIONS.md#installation-diagnostics).

Open [http://localhost:3200](http://localhost:3200) with the default settings or use your configured hostname and port. Keep access private while [registering the first administrator](docs/OPERATIONS.md#creating-the-first-administrator). Registration takes you directly to the workspace. No administrator password ships with the application.

Keep this [local test build](docs/DEVELOPMENT.md#reusing-the-test-build) running for everyday work. React source changes reload through Vite. Rerun the start command with `--build` after changes to Go code, container scripts or frontend dependencies. For startup after a host reboot, configure [automatic restart](docs/DEVELOPMENT.md#automatic-restart). Stop the project with `bash scripts/dev/test-down.sh`. Its volumes persist. Keep the checkout, project name, custom files and private state together.

### Storybook

To try the components without Go, a database or an account, use the [frontend toolchain](mp-frontend/README.md#local-development) and run these commands from the repository root.

```sh
cd mp-frontend
pnpm install --frozen-lockfile
pnpm storybook
```

Open [Storybook](http://localhost:6006). Start with **Workspace → Shell** for navigation and palettes, **Foundations → Fields** for editing, or **Components → Records → Virtual Table** for a 25,000-row example. Changes to example records stay in the preview.

### Standalone backend preview

For backend work, [GitHub Actions](.github/workflows/go-backend.yml) also builds a standalone container and executable for Linux amd64. Download the [preview artifact](docs/RELEASING.md#go-backend-preview) from a successful run and follow the [preview installation guide](deploy/INSTALL.md#standalone-backend-preview). The standalone preview requires an explicit first migration.

Use the [operator CLI](docs/architecture/GO_CLI.md) to inspect application state, apply migrations, pause traffic and workers, clear reconstructible caches and resume service. Follow [backup and recovery](docs/OPERATIONS.md#backup-and-recovery) to preserve the database, Redis drafts, files and installation keys together.

## Disposable test stands

For a temporary feature demonstration, follow the [isolated stand instructions](docs/DEVELOPMENT.md#disposable-test-stands). For an automated installation check, run the following from the repository root with the development prerequisites and Python 3 available.

```bash
bash scripts/dev/test-go-container.sh --fresh-install
```

The script stages a clean project, chooses a free loopback port starting at 3300 in steps of 100 and starts through `scripts/dev/test-up.sh`. It checks installation, first registration, record creation, persistent data after restart and manual maintenance. It removes its temporary project on exit. For package tests, CI groups and the extended lifecycle check, see [Testing](docs/TESTING.md#go-backend-checks).

To measure CPU, memory and API latency on a separate backend, run the [five-stage table benchmark](docs/TESTING.md#concurrent-browser-table-benchmark). Choose `--mixed` for [reads across three objects and permission profiles](docs/TESTING.md#concurrent-users-on-different-tables) or `--writes` for [concurrent updates and edit conflicts](docs/TESTING.md#concurrent-updates). For a running installation, use the [resource checks](docs/OPERATIONS.md#inspecting-resource-use).

## Technology Stack

### Go and React development stack

The current Compose project uses [mp-backend](mp-backend/) and [mp-frontend](mp-frontend/). With the [local toolchains](docs/DEVELOPMENT.md#local-environment) installed, run `pnpm setup:dev` and `pnpm build` from the repository root to build both. Use `pnpm build:client` for React alone. See the [library inventory](docs/architecture/CLIENT_RUNTIME.md#libraries-available-to-features) and [preflight guide](docs/TESTING.md#preflight-before-a-pull-request).

| Component | Technologies and entry points |
| --- | --- |
| Backend | [Go 1.27](mp-backend/go.mod), `net/http`, coder/websocket, Cobra and pflag. One `mpcrm` binary runs the daemon and provides a [private Unix socket CLI](docs/architecture/GO_CLI.md#process-control), including `mpcrm start -d` for a native detached start. |
| Authentication | Argon2id password verification, server-side browser sessions, CSRF checks and dedicated Bearer keys for the [integration API](docs/architecture/INTEGRATIONS.md). |
| Records and jobs | PostgreSQL 19 with pgx v5 stores records, memberships, history and jobs. [Metadata files](docs/architecture/GO_METADATA.md) define schemas and role policies. Redis 8 with go-redis v9 stores private creation drafts and selected caches. The daemon runs [scheduled work](docs/architecture/GO_JOBS.md) with robfig/cron. |
| Data exchange | Standard CSV support, Excelize for XLSX, decimal arithmetic with shopspring/decimal, OpenAPI 3.1 contracts, WebSocket events and Web Push. |
| File services | A PostgreSQL catalog and [storage adapters](docs/architecture/STORAGE_ADAPTERS.md) for local files, S3, WebDAV, Google Drive and Yandex Disk. Record images accept JPEG, PNG, GIF and WebP. |
| Browser | [React 19 and TypeScript 6](mp-frontend/package.json), Vite 8, React Router 8, TanStack Query 5, Lingui 6 and Zod 4. |
| Design system | Base UI, Tailwind CSS 4, Tabler Icons, Nunito Sans and Motion. [Storybook 11](mp-frontend/README.md#component-previews) hosts the interactive examples. |
| Record views | TanStack Table and Virtual, dnd-kit and the browser WebSocket API for [live records](docs/architecture/CLIENT_RUNTIME.md#live-records-in-react). Calendar and [Gantt planning](docs/architecture/RECORD_VIEWS.md#gantt-planning) use FullCalendar Premium and the local Gantt extension. |
| Field editors | Monaco Editor for expressions, Tiptap for rich text, React DatePicker with date-fns and IMask, and React Phone Number Input with libphonenumber-js. |
| Development | [Compose](docker-compose.yaml) and Caddy 2 serve one browser origin for the API, React client and hot reload. The [frontend image](mp-frontend/Dockerfile) uses Node.js 26 and pnpm 12. |
| Verification | Go tests with the race detector, disposable service fixtures, [concurrent reads and writes](docs/TESTING.md#concurrent-browser-table-benchmark), [Vitest, Testing Library and Playwright with Chromium](mp-frontend/README.md#checks), and GitHub Actions. |

## Documentation

| Guide | What it covers |
| --- | --- |
| [Requirements](docs/REQUIREMENTS.md) and [roadmap](docs/ROADMAP.md) | Product goals and planned work |
| [Architecture](docs/ARCHITECTURE.md) | Runtime boundaries and domain contracts |
| [Development](docs/DEVELOPMENT.md) | Local setup, code organization and engineering conventions |
| [Go backend](mp-backend/README.md) and [React client](mp-frontend/README.md) | Component-specific builds, configuration and checks |
| [Client runtime](docs/architecture/CLIENT_RUNTIME.md) | Connected routes, component conventions, editing and live data |
| [CLI reference](docs/architecture/GO_CLI.md) | Commands, states, output and exit codes |
| [Installation](deploy/INSTALL.md) and [Operations](docs/OPERATIONS.md) | Interactive and manual installation, diagnostics, maintenance and recovery |
| [Testing](docs/TESTING.md) | Focused checks, CI jobs and performance measurements |
| [Releasing](docs/RELEASING.md) and [changelog](CHANGELOG.md) | Preview artifacts, release policy and version history |

## Contributing

As you may have gathered from the introduction, I'm not a professional software developer. So if you are one and something in the code makes you question my sanity, feel free to help make it better.

Suggestions, bug reports, and contributions are welcome.

Please take a look at the [Contribution Guidelines](CONTRIBUTING.md) before getting started.

For security-related issues, see the [Security Policy](SECURITY.md).

## License

MP CRM is licensed under the GNU Affero General Public License v3.0.

See the [LICENSE](LICENSE) file for the full license text.
