# Developing MP CRM

## Development Environment

Develop on Linux or WSL 2. On WSL, store the checkout in the Linux filesystem so
file notifications and permissions work as expected. Native Windows is outside
the supported environments. macOS compatibility is best effort.

Install Git, Bash, GNU core utilities, `flock`, Docker Engine access, and Docker
Compose v2.24.4 or newer. The Compose client must support `up --wait` and the
`!reset` YAML tag. Docker Desktop with WSL integration provides the Engine for
WSL users. `docker info` verifies access to the selected Engine and
`docker compose version` verifies the Compose client. Runtime containers are
built from the Linux checkout.

The [development installer](../README.md#development-setup)
prepares missing host tools with operator consent. It supports a new Git clone
or an existing checkout without changing its branch or uncommitted source.
It reads the required pnpm, Node.js, uv and Python versions from that checkout.
To prepare a remote development branch with its matching installer, use the
[documented `--branch` command](OPERATIONS.md#installing-from-a-branch).
The branch must be pushed first; its name is shown by `git branch --show-current`
in the local checkout or by GitHub's branch selector. An explicit branch skips
the source and branch menus and pins a new checkout to the installer's commit.

The installer optionally creates the local instance configuration. It does
not install project dependencies or start application services.

Open a new terminal if tool installation changed your PATH. From the
repository root, install the locked project dependencies:

    pnpm setup:dev

This installs both JavaScript dependency sets, provisions the pinned Node.js
runtime, synchronizes the Python virtual environment, and prepares generated
Nuxt UI resources. It does not update dependency versions.

Run it again after changing branches or dependency manifests. Existing host
tools and project-managed runtimes are reused where compatible.

[TESTING.md](TESTING.md) owns test requirements and selection. Container builds
use the same lockfiles and do not require a host dependency installation.

The pinned Vue DOM runtime uses a pnpm patch for DOM event ordering. Its event
listener and dispatch timestamps use the monotonic browser clock so a system
clock adjustment cannot discard a user's click. Remove the patch when the Vue
version selected for the client passes `vue-event-timing.test.ts` unpatched.

## Local Environment

After preparing the environment and configuring an instance, run
`pnpm setup:dev`, followed by `pnpm dev`, from the checkout.

The first launch initializes the database and administrator, then starts
the development stack and checks readiness. The access table is written
directly to the terminal after readiness, including the initial password
when it is available in that run. A generated password is delivered once;
a manually selected password must be entered again on first launch.
Neither is stored in the instance environment file by the interactive installer.

Subsequent launches preserve the existing configuration and data.
New installer-managed development projects use unique names so multiple
prepared checkouts do not accidentally share Docker resources. A selected
web port must still be free when the instance starts.

Use `pnpm dev:down` to stop the stack. For manual setup without the
interactive installer, follow the steps below.

Create a private `.env` from [the example](../.env.example). Fill the three
PostgreSQL role passwords and the bootstrap administrator password. Use a unique
value for each. `openssl rand -hex 24` can generate a password. The development
origin and ports in the example bind to loopback.

```sh
cp .env.example .env
chmod 600 .env
pnpm dev
bash deploy/crm.sh --development status
pnpm dev:down
```

Use `http://localhost:3200` or `http://127.0.0.1:3200` through Caddy.
For a development HTTP origin configured with either hostname, the server
accepts both hostnames on the configured port for API and WebSocket requests.
The configured origin remains the base of invitation and password reset links.
Browser sessions are scoped to each hostname. Caddy routes API requests to the
internal backend and other requests
to Vite, including its HMR WebSocket. Vite reads the mounted client source and
resources. Backend Python, dependencies and factory metadata come from the
built image. With HMR enabled, Vite handles source updates and reloads after
its server restarts. Set `MP_CRM_VITE_HMR=0` to use the application's client
revision prompt for source edits. For local API diagnostics, explicitly add
`--override compose.local.yaml` on each launcher invocation to publish
`API_PORT` on loopback.

Outside Compose, `pnpm --dir app dev` starts Vite for frontend-only work.
To connect Vite to a standalone backend, run these commands from the
repository root in separate terminals. Start the backend on port 3201
with `MP_CRM_AUTH_WEB_ORIGIN=http://localhost:3200`.

```sh
MP_CRM_VITE_HMR=1 pnpm --dir app dev --port 3211
MP_CRM_WEB_MODE=development MP_CRM_WEB_VITE=127.0.0.1:3211 \
  MP_CRM_WEB_API=127.0.0.1:3201 caddy run --config deploy/Caddyfile
```

Open `http://localhost:3200` for the same-origin application.
`pnpm --dir app preview` uses Caddy to serve a locally built frontend with
the same standalone API port. These commands require a local Caddy binary.
The Compose workflow includes Caddy in the image.

Rebuild the stack after changing any of those
inputs, a lockfile, or Vite configuration. Assign a new path outside the
checkout to each reload backup.

```sh
mkdir -p -m 700 "$HOME/mp-crm-backups"
pnpm dev:reload \
    "$HOME/mp-crm-backups/dev-before-reload-$(date +%Y%m%d-%H%M%S)"
```

Development startup recreates application containers using the current
development image while retaining persistent volumes.

The reload retains the original image under a dedicated backup tag, builds
the new image before stopping the writers, takes a backup, and runs the
one-shot installer before starting the updated services. Keep the retained
image for as long as its backup may be needed for recovery.

Verify a completed backup with:

    bash deploy/crm.sh verify "$backup"

Replace "$backup" with the actual backup directory. If the
installer fails, inspect the logs before deciding whether to recover the
backup. A routine stop retains PostgreSQL, configuration, file, and
restore-key volumes. [OPERATIONS.md](OPERATIONS.md) explains the backup and
recovery procedures and external services.

For database inspection from Linux or WSL, add `--publish-postgres` to the
launcher options. It publishes only to loopback. `POSTGRES_PORT=0` (the
implicit default) asks Docker to choose an available port. Use the same
options on subsequent launcher calls for that project. An explicit fixed port
may be useful for local tools. Run the following to find the published port.

```sh
docker compose -f compose.yaml -f compose.database-port.yaml port db 5432
```

### Parallel Development

Reuse an assigned Git worktree when it is idle and has no pending changes.
Create new branches on the base specified by the [branching model](../CONTRIBUTING.md#branching-model).

Use a separate checkout and environment file for each concurrent stack. Set a
unique `COMPOSE_PROJECT_NAME`, `WEB_PORT`, and
`MP_CRM_AUTH_COOKIE_NAME`, and adjust `MP_CRM_AUTH_WEB_ORIGIN` to match the web
port. Cookies are scoped by host and name, regardless of port. Each Compose
project gets its own database, configuration, files, restore key, network, and
development image tag.

```sh
bash deploy/crm.sh --development --env-file .env.parallel start
bash deploy/crm.sh --development --env-file .env.parallel stop
```

For externally hosted dependencies, give each stack its own PostgreSQL database
and role names, Redis namespace, and object storage bucket if used.

### Disposable Test Stands

For manual verification of the current working tree, create an independent
test installation without committing changes or modifying an existing
development environment.

    bash scripts/dev/test-up.sh
    bash scripts/dev/test-up.sh --port 3300
    bash scripts/dev/test-down.sh --list
    bash scripts/dev/test-down.sh
    bash scripts/dev/test-down.sh --all

Each invocation of `test-up.sh` builds a separate application image from
the current checkout, including uncommitted changes. The stand uses the
built frontend, a local HTTP origin, an isolated PostgreSQL database,
bundled Redis, private Compose resources and generated credentials.

The registry is stored under `~/.local/state/mp-crm/test-stands/`, separately
for each Docker Engine. Stands can be managed across local Git worktrees.
The startup command prints the browser address, administrator login,
and a command to read the password from the private environment file.
Passwords are not printed automatically.

`test-down.sh` accepts a stand identifier, an interactive selection, or
an explicit `--all` option. Destruction requires both a valid registry
entry and matching Docker ownership labels. It removes the selected
stand's containers, volumes, networks, application image tag and local
state. Shared dependency images and build caches are retained.

Interrupted or failed installations remain registered for explicit cleanup.
These scripts require a local Linux Docker Engine and are supported on
Linux and WSL 2. They must not be used as production deployment tools.

## Source Code Organization

The source code structure must reflect the system architecture and component responsibility boundaries.

Follow established dependency directions, component interaction rules, and ownership of functionality.

The overall architecture and application structure are described in [ARCHITECTURE.md](ARCHITECTURE.md). Individual mechanism contracts are defined in the corresponding documents in [architecture/](architecture/).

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

## Dependency Management

Prefer supported capabilities of existing dependencies over developing custom equivalents.

New dependencies may be introduced without separate approval when there is a justified need and the project's architectural conventions are respected.

Significant changes to the technology stack, including replacement of foundational libraries and frameworks, require prior discussion and agreement.

When selecting a dependency, consider:

- Compliance with functional requirements.
- Compatibility with existing technologies.
- Maintenance and development status.
- Security.
- License compatibility with the project.
- Impact on system complexity, performance, and maintainability.

Do not introduce dependencies that duplicate existing capabilities without a justified need.

Tool and dependency versions must support reproducible builds and verification.

Dependency lockfiles must be tracked in the repository and updated using the established package management tools.

Do not update unrelated dependencies as part of regular functional changes.

## User Interface

The user interface must maintain consistent visual design and behavior across all areas of the application.

Use existing components, controls, styles, icons, and shared interaction mechanisms.

Identical behavior should be provided by a shared implementation. Context-specific differences should be handled through established contracts and parameters.

Do not create specialized components or independent interaction implementations solely for a particular area of the application.

When modifying a shared component, account for all affected usage contexts.

Specific conventions for component structure, visual design, and interactions are defined in [UI_COMPONENTS.md](architecture/UI_COMPONENTS.md) and the documentation of the corresponding mechanisms.

## Localization

User-facing interface strings must use the established localization mechanism.

Do not hardcode user-facing strings in component source code or runtime mechanisms in a way that bypasses localization.

When adding or changing functionality, update the corresponding translation resources for supported locales.

Do not use display labels or translations as technical identifiers or business logic conditions.

Specific localization contracts are defined in [LOCALIZATION.md](architecture/LOCALIZATION.md).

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

Caches, installed dependencies, local virtual environments, temporary files, diagnostic materials, and local build artifacts must not be included in the repository without a justified need.

File exclusion rules must be kept up to date.

## Verification and Submission of Changes

Development and submission of changes follow [CONTRIBUTING.md](../CONTRIBUTING.md).

Selection and execution of the necessary checks follow [TESTING.md](TESTING.md).

Release preparation and publication follow [RELEASING.md](RELEASING.md).

When changing architecture, engineering conventions, tools, or development processes, update the corresponding documentation as part of the same task.
