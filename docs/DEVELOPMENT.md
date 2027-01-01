# Developing MP CRM

For development in `mp-backend`, start with the [Go development container guide](../mp-backend/README.md#development-container). To reproduce a GitHub Actions job with disposable services, see [Go backend checks](TESTING.md#go-backend-checks).
For the React client in `mp-frontend/`, see the [frontend development guide](../mp-frontend/README.md).

## Development Environment

Use Linux or WSL with Bash, GNU core utilities, Docker Engine and Docker Compose v2.24.4 or newer for the full development stack. The first build needs access to the image registries, the Go module proxy and checksum service, and the npm registry. The images supply the application toolchains, PostgreSQL, Redis and Caddy.

For native Go builds and tests use the toolchain in [go.mod](../mp-backend/go.mod). Run module commands from `mp-backend/`. The [native build instructions](../mp-backend/README.md#build-and-try-it) explain how to start a separate daemon. For a test with disposable dependencies, use the [CI scripts](TESTING.md#go-backend-checks).

### React development

The [React client](../mp-frontend/package.json) has its own package manifest, lockfile and scripts. Use the Node.js and pnpm versions in the [frontend guide](../mp-frontend/README.md). Start in the repository root.

```sh
cd mp-frontend
pnpm install --frozen-lockfile
```

Choose the environment for the behavior you want to exercise.

| Goal | How to run it | What to expect |
| --- | --- | --- |
| Look up an existing component | `pnpm storybook` in `mp-frontend/` | Browse [local examples](../mp-frontend/README.md#component-previews) at [localhost:6006](http://localhost:6006) without Go. |
| Check the React entry point in isolation | `pnpm dev` in `mp-frontend/` | [Vite](../mp-frontend/vite.config.ts) requires port 3201. At `http://localhost:3201` the client offers a retry because standalone Vite has no IAM service. |
| Exercise real sign-in, registration and account preferences | Follow [Local Environment](#local-environment) from the repository root | Use Caddy's browser URL. It serves the React client and forwards the [browser API](ARCHITECTURE.md#browser-and-integration-api-contracts) on the same origin. |

At the repository root, [`pnpm setup:dev`](../package.json) installs the locked repository tools and React workspace and verifies Go modules. `pnpm build:client` writes the production client to `mp-frontend/dist/`. `pnpm build:server` writes `mp-backend/bin/mpcrm`. Run `pnpm build` for both. See the [application image](RELEASING.md#application-image-and-deployment-archive) for packaging. The React development image runs Vite from source. For a static copy of the previews, run `pnpm exec storybook build` in `mp-frontend/`. The output in `storybook-static/` contains the component catalog. See [UI testing](TESTING.md#user-interface-testing) for the React checks.

### UX prototypes

Start with the current screen, its shared components and the agreed user scenario. Storybook is an optional reference for reuse. Examples can lag behind the application. Check current consumers before introducing a new control or changing a shared one.

Use a prototype to settle a specific design question. Prefer switchable alternatives in the existing screen so the surrounding navigation, available space and data density stay visible. Keep experimental writes in memory, isolate sample data from the application and keep the experiment out of production builds.

Record the chosen behavior and the reason for it in the relevant task. Keep the experiment available on a separate prototype branch, with a link from the task when suitable for publication. Implement the chosen behavior in the working branch without the switcher, discarded variants or simulated writes. Verify the [actual interaction](TESTING.md#interaction-checks) in the application.

## Local Environment

Use a persistent local test build for day-to-day work. The default browser URL is [http://localhost:3200](http://localhost:3200). For an existing build, keep its checkout, `.env`, Compose overrides, project name, volumes and `mpcrm-data/` together. Check `docker compose ps -a` from that checkout before starting another instance. See [disposable test stands](#disposable-test-stands) for isolated demonstrations and installation checks.

### First start

From the repository root, copy [.env.example](../.env.example) to `.env` only if that file does not exist. Restrict its permissions with `chmod 600 .env`. Choose a unique `COMPOSE_PROJECT_NAME`, private nonempty `DB_PASSWORD` and `REDIS_PASSWORD` values and an available `HTTP_PORT`. Keep the service names and internal ports for the bundled databases. Use `POSTGRES_PORT=0` and `REDIS_PUBLISH_PORT=0` for Docker-assigned loopback ports.

```bash
bash scripts/dev/test-up.sh --build
docker compose wait install
docker compose ps -a
docker compose exec -T server mpcrm status
```

The installer should exit with code 0 and the application should report `ready`. Use the configured hostname and port. Keep the installation private until [first administrator registration](OPERATIONS.md#creating-the-first-administrator).

### Reusing the test build

- **React changes.** Vite serves the mounted source, translations and public files directly from the checkout. Leave a healthy build running. Editing those files requires no Compose command, installation, data import or migration.
- **Starting an existing build.** Run `bash scripts/dev/test-up.sh` with the original project settings. The [wrapper](../scripts/dev/test-up.sh) runs `docker compose up -d` and forwards its arguments. It can start the one-shot installer again. The [installer](OPERATIONS.md#installation-diagnostics) applies migrations only when the application reports `migration_required` and the CLI confirms a pending migration.
- **Rebuilding images.** After changes to Go code, container scripts or frontend dependencies, run the [first start commands](#first-start) with the existing configuration and data.
- **Taking the build down.** Run `bash scripts/dev/test-down.sh` only when you intend to remove the project's containers. Its named volumes and bind-mounted files survive. Container restart policies cannot bring back removed containers.

### Automatic restart

Detached startup leaves the services running when the terminal closes. To bring them back when Docker starts, configure a restart policy for the five long-running services. The [base development file](../docker-compose.yaml) leaves this policy unset. Keep `install` as a one-shot service with `restart: "no"`.

For example, on Linux or WSL save this private override as `.runtime/restart.yaml` in the checkout.

```yaml
services:
  db:     { restart: unless-stopped }
  redis:  { restart: unless-stopped }
  server: { restart: unless-stopped }
  web:    { restart: unless-stopped }
  proxy:  { restart: unless-stopped }
```

In the root `.env`, set `COMPOSE_FILE=docker-compose.yaml:.runtime/restart.yaml`. If a local override already configures these services, preserve it and check its policies first. Apply changed settings with `bash scripts/dev/test-up.sh`. Docker must itself start on the host. A service you stopped manually stays stopped until you start it again.

### Parallel Development

Use a distinct checkout, project name, published ports and browser session for each installation. The project name scopes the Compose network and named volumes. The bind mount under `mpcrm-data/` belongs to the checkout. A new project name in the same directory would still use those files. Cookies can be shared across ports on the same host, so separate browser profiles or hostnames may be needed. Keep database and Redis instances separate.

### Disposable Test Stands

Start a temporary demonstration stand only on explicit request. Follow [parallel development](#parallel-development) to isolate it from the persistent build. In the stand's own `.env`, set `HTTP_PORT` to the first free loopback port in the sequence 3300, 3400, 3500 and so on. The start wrapper uses the configured port. Run `bash scripts/dev/test-up.sh --build` in the stand's checkout. After the demonstration, verify the project name and run `bash scripts/dev/test-down.sh` there. Leave the persistent build running.

For an automated clean installation check with Python 3 available on the host, run `bash scripts/dev/test-go-container.sh --fresh-install`. This [installation check](TESTING.md#installation-upgrades-and-recovery) stages an independent copy of the build inputs, selects a free loopback port from the same sequence by default, starts through `scripts/dev/test-up.sh` and cleans up its own project on exit.

## Source Code Organization

The source code structure must reflect the system architecture and component responsibility boundaries.

Follow established dependency directions, component interaction rules, and ownership of functionality.

The overall architecture and application structure are described in [ARCHITECTURE.md](ARCHITECTURE.md). Individual mechanism contracts are defined in the corresponding documents in [architecture/](architecture/).

The Go executable starts in `mp-backend/cmd`. Under `internal/`, `app` assembles the running services, `cli` owns local commands, `api/web` and `api/v1` handle the two HTTP contracts, `core` contains domain behavior, and `postgres` and `redis` implement persistence. The installer loads factory definitions and protection from `mp-backend/resources/metadata`. The active catalog and installation overrides live in PostgreSQL. For an older checkout, preserve the original data directory during [migration](OPERATIONS.md#catalog-migration). See [Go CLI](architecture/GO_CLI.md) and the [OpenAPI discovery](architecture/GO_OPENAPI.md) when changing public contracts.

In `mp-frontend/`, [main.tsx](../mp-frontend/src/main.tsx) sets up the application providers and [App.tsx](../mp-frontend/src/App.tsx) owns browser routes. The [src/ui](../mp-frontend/src/ui/) directory contains reusable controls, CRM fields and record views. Browser features use the web API. Follow the [client runtime](architecture/CLIENT_RUNTIME.md) for components, data access and state management.

Local extensions live under `mp-packages/`. The frontend [pnpm workspace](../mp-frontend/pnpm-workspace.yaml) links the [Gantt package](../mp-packages/fullcalendar-gantt/README.md) directly. Install from `mp-frontend/` as usual. Compose supplies the additional `gantt` build context. To build just the React development image from the repository root, use `docker build --build-context gantt=./mp-packages/fullcalendar-gantt ./mp-frontend`.

[Storybook](../mp-frontend/.storybook/main.ts) discovers `src/**/*.stories.tsx`. Its [preview](../mp-frontend/.storybook/preview.tsx) supplies the shared stylesheet, overlay scrolling, Lingui and TanStack Query. Keep sample data and development controls in previews and test fixtures. Adding a story alone leaves the application routes unchanged.

Do not introduce directories, modules, layers, or abstractions solely to make the source code appear more organized.

Component boundaries should reflect responsibilities, dependencies, and the ability to change components independently.

## Code Quality

Source code must be written for human readability, understanding, and maintenance.

### Readability

- Use clear and unambiguous names that reflect the purpose of entities and operations.
- Prefer explicit contracts and clear control flow.
- Use project terminology consistently.
- Avoid unnecessary abbreviations, excessively dense expressions, and constructs that make the code difficult to understand.
- Do not confuse simplicity with a reduced line count.

The size of a file, function, or class is not, by itself, sufficient grounds for refactoring. However, excessive responsibility and tight coupling should be treated as potential architectural problems.

### Separation of Responsibilities and Reuse

Each component must have a defined responsibility.

Before introducing a new mechanism, investigate existing implementations and the capabilities of the libraries and frameworks already in use.

Prefer reusing existing mechanisms over creating parallel implementations.

Reuse should be based on shared responsibilities, contracts, and behavior, not merely on superficial code similarity.

Do not create shared abstractions for functionality with different invariants or reasons to change.

Do not introduce additional layers, interfaces, adapters, factories, or supporting mechanisms without a justified need.

Standard functionality must use shared platform mechanisms. Specialized implementations are appropriate when distinct requirements or designated extension points justify them.

### Typing

Use strict typing and explicit data contracts.

Do not circumvent type safety through unjustified type conversions, overly broad types, or disabled checks.

Exceptions are permitted only when supported by a specific technical justification and must be limited to the necessary scope.

Component boundaries and external input must be validated according to established contracts.

### Comments and Code Documentation

Code identifiers, comments, and documentation within source files must be written in English.

Document public programming contracts, non-obvious decisions, invariants, constraints, and the rationale behind the chosen approach.

Comments should explain information that cannot be unambiguously determined from the code itself.

Do not use comments to restate obvious implementation behavior.

Do not use comments to store development history, reports of fixes, or intermediate decisions.

When changing an implementation, update its associated comments and documentation.

### Refactoring

Refactoring must preserve existing behavior and supported contracts unless the agreed task explicitly involves changing them.

Do not reinforce existing architectural violations when modifying the affected code.

Do not turn localized changes into unplanned refactoring of an entire subsystem.

When replacing a working mechanism, retain the existing implementation until its replacement is ready and verified, unless the agreed task specifies otherwise.

Do not introduce hidden workarounds, fabricated results, or unjustified compatibility mechanisms.

## Formatting and Static Analysis

Source files and text documentation use UTF-8 encoding and LF line endings.

Formatting, type checking, and static analysis must use the project's established tools and version-controlled configurations.

Do not introduce separate formatting rules for individual developers or editors.

Do not disable or weaken checks solely to obtain a superficially successful result.

Avoid widespread source code reformatting as part of unrelated changes.

Changes to shared formatting and static analysis rules must be justified and agreed upon as changes to the project's engineering conventions.

Use `gofmt` on changed Go files. Run `go vet ./...` and `go mod tidy -diff` from `mp-backend/` for the static and module checks. Run `pnpm typecheck` from `mp-frontend/` for the React client. See [test selection](TESTING.md#test-selection) for behavioral checks.

## Dependency Management

Prefer supported capabilities of existing dependencies over developing custom equivalents.

New dependencies may be introduced without separate approval when there is a justified need and the project's architectural conventions are respected.

Significant changes to the technology stack, including replacement of foundational libraries and frameworks, require prior discussion and agreement.

Evaluate dependencies against these criteria.

- Compliance with functional requirements.
- Compatibility with existing technologies.
- Maintenance and development status.
- Security.
- License compatibility with the project.
- Impact on system complexity, performance, and maintainability.

Do not introduce dependencies that duplicate existing capabilities without a justified need.

Tool and dependency versions must support reproducible builds and verification.

Dependency lockfiles must be tracked in the repository and updated using the established package management tools.

Review changes to `mp-backend/go.mod` and `mp-backend/go.sum` together. Keep `mp-frontend/package.json` and `mp-frontend/pnpm-lock.yaml` consistent with the pinned package manager.

Do not update unrelated dependencies as part of regular functional changes.

## User Interface

The user interface must maintain consistent visual design and behavior across all areas of the application.

Use existing components, controls, styles, icons, and shared interaction mechanisms.

Identical behavior should be provided by a shared implementation. Context-specific differences should be handled through established contracts and parameters.

Do not create specialized components or independent interaction implementations solely for a particular area of the application.

When modifying a shared component, account for all affected usage contexts.

Follow the [React component conventions](architecture/CLIENT_RUNTIME.md#component-conventions) for the shared primitives, Tailwind tokens and CRM fields. Use the [UI design reference](architecture/UI_COMPONENTS.md) when planning interactions on new screens.

## Localization

User-facing interface strings must use the established localization mechanism.

Do not hardcode user-facing strings in component source code or runtime mechanisms in a way that bypasses localization.

When adding or changing functionality, update the corresponding translation resources for supported locales.

Do not use display labels or translations as technical identifiers or business logic conditions.

For React, update the matching [English](../mp-frontend/resources/i18n/en/) and [Russian](../mp-frontend/resources/i18n/ru/) Lingui catalogs together. See [localization](architecture/LOCALIZATION.md) for the distinction between interface messages and labels from the server.

## Configuration and Security

Environment configuration must be kept separate from source code.

Personal settings, actual domains, private infrastructure addresses, secrets, and credentials must not be embedded in source code, scripts, shared configuration files, or documentation.

Configuration examples must use safe demonstration values and include the necessary explanations.

Do not use production credentials or infrastructure for regular development.

When working with local data, account for its confidentiality and preservation requirements.

Destructive checks and experiments that may damage data or configuration must be performed in isolated environments.

## Debugging and Diagnostics

Use the project's established logging, debugging, profiling, and observability mechanisms for diagnostics.

When investigating defects, identify their underlying causes rather than merely addressing visible symptoms.

Performance changes must be evaluated using reproducible measurements in accordance with [TESTING.md](TESTING.md).

Do not leave temporary diagnostic code, unjustified logging, or debugging tools intended solely for the current task in the source code.

Do not include secrets, credentials, or confidential information in diagnostic messages.

## Generated Files and Temporary Resources

Generated files must be produced using reproducible, established project tools.

Do not manually modify generated files when changes should instead be made to their source or generator.

Generated files may be tracked in the repository when required for reproducibility, distribution, or the established development process.

Caches, installed dependencies, temporary files, diagnostic materials, and local build artifacts must not be included in the repository without a justified need.

File exclusion rules must be kept up to date.

## Verification and Submission of Changes

Development and submission of changes follow [CONTRIBUTING.md](../CONTRIBUTING.md).

Selection and execution of the necessary checks follow [TESTING.md](TESTING.md).

Release preparation and publication follow [RELEASING.md](RELEASING.md).

When changing architecture, engineering conventions, tools, or development processes, update the corresponding documentation as part of the same task.
