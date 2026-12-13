# Testing MP CRM

## Go backend checks

The [Go backend workflow](../.github/workflows/go-backend.yml) runs six test jobs with the race detector and one independent [production build](RELEASING.md#go-backend-preview). The final `verify` job requires all seven to pass. Pushes to `refactor/go-backend` and `refactor/full-rewrite` and pull requests into `refactor/full-rewrite` run the workflow for changes to the backend or its build and test inputs.

| Job | Coverage |
| --- | --- |
| `core` | Formatting, module graph, `go vet`, browser OpenAPI generation and every package outside the two groups below. Includes Redis sessions, module boundaries and local storage protocol tests with `rclone`. |
| `application` | CLI processes with `-services`, explicit migrations, failed migration recovery, maintenance across restarts, application startup and shutdown, both HTTP APIs and authenticated session recovery. Process tests share installation keys for the lifetime of their database. The application uses another database. |
| `postgres` | Four runners split the sorted list of top-level tests in `internal/postgres` by position. Subtests stay together. Each runner compares its selected and executed test names. |
| `preview` | The compiled image waits for an explicit CLI migration, then creates the first administrator, a record and a draft via the browser API. Maintenance must disconnect PostgreSQL and Redis, block application commands and survive container replacement. Cache clearing must preserve the draft and login. The test checks the session, metadata revision, key files, storage health and installation markers and queries the job counters before packaging. |

Run one or more groups from the repository root on Linux as a regular user with Go from [go.mod](../mp-backend/go.mod), a C compiler, Docker, OpenSSL and `rclone`. Each invocation starts its own authenticated PostgreSQL and Redis containers with random loopback ports and removes them on exit. This isolates database-wide session notifications. The scripts reject unexpected skipped tests. The external S3 bucket check and four performance measurements remain opt-in.

```bash
bash scripts/ci/test-go.sh core
bash scripts/ci/test-go.sh application
for shard in 1 2 3 4; do bash scripts/ci/test-go.sh postgres "$shard" 4 || exit 1; done
```

For the development installer and proxy, use the [fresh installation check](../mp-backend/README.md#clean-installation). It checks that installation invokes the migration once, skips it on restart and respects an operator pause. The preview uses the same [HTTP checks](../scripts/dev/go_install_probe.py) directly against Go and needs no frontend.

### Focused checks

For Go collaboration, use the disposable PostgreSQL and Redis fixtures in the [backend guide](../mp-backend/README.md#verification). Run `go test -race -count=1 -run 'History|Collaboration|Push|Live|PassiveSession|BrowserAdministratorPublishesDurableMetadata|WebContract' ./internal/postgres ./internal/api/web ./internal/core/push ./internal/iam ./internal/app ./tools/webopenapi`. The browser test uses real session cookies and a loopback WebSocket to compare two users, deny an unrelated group, replay a change and handle a stale save and deletion. The Web Push tests use a local TLS receiver. They do not contact user devices.

For CLI changes, run the [Go module checks](../mp-backend/README.md#verification), including process tests over real Unix sockets. The same guide describes the disposable PostgreSQL fixture for Go metadata, accounts and record transactions. The draft HTTP integration tests also use a disposable Redis namespace. To exercise the Go backend with PostgreSQL and Redis, use the [Go development container](../mp-backend/README.md#development-container). For the React client, run the [focused frontend checks](../mp-frontend/README.md#checks). The pnpm preflight and Compose deployment drills below target the [Python/Vue checkout](../README.md#quick-start).

Exercise the [root record limit](architecture/RECORDS.md#root-record-limit) with `go test -race -count=1 -run 'RootRecord|BatchPermissionsAndJob|BatchPageConflict|RecordGraphThroughBrowserAndPublicAPI|BrowserRunsPagedImportAndExport|WebContract' ./internal/api/... ./internal/postgres ./internal/app ./internal/core/jobs/bulk ./tools/webopenapi`. Check the first 200 roots with their links, the continuation and full total, rejection of 201 explicit items, and background processing beyond that boundary.

For record query changes, use the disposable PostgreSQL and Redis settings above and run `go test -race -count=1 ./internal/core/expressions/... ./internal/core/metadata/... ./internal/postgres ./internal/api/... ./internal/app ./tools/webopenapi` from `mp-backend`. Include [shared filter examples](../mp-backend/internal/core/expressions/testdata/filter-cases.json) when changing operand semantics. The Go tests check these examples, compare stored queries with in-memory evaluation, cancel a blocked database read and exercise both HTTP contracts. Without the disposable services, integration tests can skip.

For [views](architecture/GO_PRESENTATION.md), [pipelines](architecture/GO_PIPELINES.md), [processes](architecture/GO_WORKFLOWS.md) and [integrations](architecture/GO_WEBHOOKS.md), use both disposable services and run the following from `mp-backend`.

```sh
go test -race -count=1 -run 'Presentation|Calendar|Pipeline|Workflow|PublicationRejectsAmbiguous|RecordKey|Webhook|OpenAPI|RecordGraphThroughBrowserAndPublicAPI|WebContract' ./internal/core/{presentation,pipelines,workflows} ./internal/postgres ./internal/api/... ./internal/adapters/outbound ./internal/app ./tools/webopenapi
```

Check restricted totals and drilldowns, date boundaries, concurrent admission to the last stage slot, transactional rollback, worker recovery, approval after permission changes and replay of a lost response. The outbound adapter uses a local TLS receiver. Run `go test -race -count=1 ./internal/adapters/outbound ./internal/core/integrations` for the complete delivery and signing checks.

For [browser settings](architecture/PREFERENCES.md#browser-theme-in-go), use disposable PostgreSQL and Redis with `go test -race -count=1 ./internal/api/web ./internal/app ./internal/postgres ./internal/redis ./tools/webopenapi` from `mp-backend`. Cover the two-account browser workflow, lost-update protection, format changes, cache separation, corruption and revocation of the live administrator grant.

When changing [object indexes](architecture/GO_METADATA.md#object-indexes), exercise metadata publication and replay, storage verification, filtering, matching and both scoped record schemas with the [Go database fixtures](../mp-backend/README.md). Check query plans with selective values as well as result semantics for null and inaccessible fields.

To measure overlapping [unique keys](architecture/GO_METADATA.md#composite-uniqueness-in-go) against the disposable PostgreSQL cluster, run `MPCRM_TEST_UNIQUE_SETS=1 go test -count=1 -v -run '^TestUniqueSetMatrix$' ./internal/postgres`. Compare preview statements, latency, index size and import throughput on the same host. The fixture varies the number and width of integer keys with a fixed input width. Text values can have a different storage cost.

For Go queues and bulk jobs, run `go test -race -count=1 ./internal/core/jobs/... ./internal/postgres ./internal/api/web ./internal/app ./internal/core/storage/...` from `mp-backend`. Set `MPCRM_TEST_METADATA_DATABASE_URL` to a disposable PostgreSQL cluster to exercise concurrent claims, recovery, scheduling and real record permissions.

For Go file storage, run `go test -race -count=1 ./internal/core/storage/... ./internal/adapters/storage ./internal/api/v1 ./internal/api/web` from `mp-backend`. Set `MPCRM_TEST_METADATA_DATABASE_URL` to a disposable PostgreSQL cluster and include `./internal/postgres ./internal/app` to exercise encrypted credentials, repair leases, role boundaries and HTTP transfer to real directories. Set `MPCRM_TEST_DRAFT_REDIS_URL` as well and run `go test -race -count=1 -run "StorageAdministrator|AttachmentTree|AttachmentPlacement|UploadCleanup|RecordBlobKey|RepairFromRenamedRecordDirectory|CopyPlacement|RenderImage" ./internal/app ./internal/postgres ./internal/core/storage` for binding on both transports, live and discarded drafts, comments, crop, profiles, attachment tree permissions and query counts, interrupted moves, duplicate titles, provider marker conflicts, CRM and manual renames, single-destination recovery and cleanup. The adapter tests can run against a local protocol fixture when rclone is installed. No live cloud account is required.

With `rclone` on PATH, the adapter tests use local protocol fixtures for S3, WebDAV and the Google service-account token exchange and Drive transfer. Yandex tests exercise the OAuth header, signed data transfers and verification of the account on credential rotation. To check a separate S3 implementation, set `MPCRM_TEST_S3_ENDPOINT` (HTTPS), `MPCRM_TEST_S3_BUCKET`, `MPCRM_TEST_S3_KEY` and `MPCRM_TEST_S3_SECRET`, optionally `MPCRM_TEST_S3_REGION` and `MPCRM_TEST_S3_CA` (PEM file). Run `go test -race -v -count=1 -run '^TestS3CompatibleServerRoundTrip$' ./internal/adapters/storage`. Use a disposable bucket with authenticated access. This check writes uniquely named test objects for all three purposes and expects an invalid signature to fail. Dispose of the bucket and its contents with the fixture.

For [protected fields](architecture/ACL.md#protected-field-values), run the following in `mp-backend` with disposable PostgreSQL and Redis. Check role upgrades, direct and group membership, delegated metadata editing, grants on compound fields, independent outputs, file uploads, API discovery and retries after a permission change.

```sh
go test -race -count=1 -p 4 -run 'Protected|FactoryGeneral|FactoryRoleUpgrade|EditorSchemaProjectionCost|RecordGraphThroughBrowserAndPublicAPI|BrowserAdministratorPublishesDurableMetadata|DelegatedSettings|SchemaPlan|WebContract' ./internal/core/metadata/... ./internal/postgres ./internal/api/web ./internal/app ./tools/webopenapi ./resources
```

For the browser editor, task plans, resources and file exchange, use the same disposable services. Run the following in `mp-backend`.

```sh
go test -race -count=1 -run 'Editor|DynamicRule|Task|Resource|Availability|Sheet|Import|Legacy|Convert|RecordGraphThroughBrowserAndPublicAPI|WebContract' ./internal/core/{tasks,planning,transfer,jobs/bulk} ./internal/postgres ./internal/api/... ./internal/app ./tools/webopenapi
```

`TestEditorSchemaProjectionCost` compares full, narrow and conditional schema reads on an object with 300 custom fields. Adding 100 inaccessible protected fields to the requested selection must leave the response size unchanged without increasing the SQL count. Run it with `-v` without race instrumentation to inspect payload sizes, SQL counts and timings. Keep access checks active for every request. The synthetic ZIP in `internal/app/testdata` was generated by the v1 configuration writer. Exercise it with the browser session, a stale confirmation and a damaged member. Task and resource fixtures cover restart and competing attempts to reserve the remaining capacity.

## Wide record query measurements in Go

From `mp-backend`, point `MPCRM_TEST_METADATA_DATABASE_URL` at a disposable PostgreSQL cluster whose test role can create databases. Run this opt-in performance test separately from other suites. A loopback HTTP test server, a read-only API key and a database per shape are created and cleaned up by the test. No CRM instance or Redis is required.

```sh
MPCRM_TEST_WIDE_QUERIES=1 go test -count=1 -v ./internal/postgres -run '^TestWideQueryMatrix$'
```

For one case, use `-run '^TestWideQueryMatrix$/^fields300$/^rows10000$/^clients4$'`. Add `-race` to check concurrency in a separate run. Race instrumentation changes the timings and memory usage.

The matrix reads the first 100 rows through the v1 query handler with 1 and 4 concurrent clients. Each database has 100, 1,000 or 10,000 visible records and an earlier inaccessible row. A role restricts the key to its own rows. Each projection has 20, 100 or 300 logical fields including a title, integers and a reference to a Group. The test checks the returned width, linked title, page length and exclusion of the hidden row. It populates the synthetic data before measurement and runs `ANALYZE`.

For relations and computed fields run `-run '^TestWideRelationMatrix$'` with the same settings. The `mixed` and `picker` cases share a database and projection. Both include a to-many membership, a contact collection, a stored expression, a virtual Lookup and a virtual Rollup. The picker adds the source record, a configured field condition and filters on calculated and contact values. Compare statement counts, response size, memory and elapsed time at equal widths and concurrency. The timings include the local HTTP client.

To compare filtering and counting on the same database, use `-run '^TestWideQueryFilterCost$'` with the same environment variables. This case uses 10,000 rows and 300 fields. It compares the first unfiltered page with a page selected by the title substring `Row 9` and the range `n0 >= 8500 and n0 < 9500`, adds a comparison to a related team name and a second numeric column, then requests only the count for the original predicate. It verifies rows 9000 through 9099 on the filtered page and a total of 500 across all pages. Imports, later pages and browser rendering require separate workloads.

- **Cold** covers one request per client using a fresh HTTP server, client and pgx pool. PostgreSQL and operating-system caches are left intact. **Warm** covers 20 subsequent requests shared between clients.
- `sql/op` counts calls traced by pgx per request. `pgx` includes the database round trip and row consumption through pgx. `links` is the part of that time spent fetching relation members and labels. These times overlap the HTTP measurements.
- `ttfb` is the mean time to the first response byte. `http50` and `http95` are the median and 95th percentile through receipt of the full uncompressed body. `bodyB` is its average size in bytes. Treat small-sample percentiles as diagnostics.
- `repository` measures the server query from entry to return, including database calls, projection, page size accounting and transaction completion. It overlaps `pgx`. `serverEncode` measures the v1 JSON adapter after the response headers until the first body write. The adapter encodes the full page in memory before that write. This interval excludes network transfer.
- `jsonDecode` and `jsonEncode` time separate decoding and re-encoding of the returned page after the HTTP batch. They estimate codec costs independently of the server request.
- `allocB` and `allocs` are process-wide Go allocation deltas per request, including the test client. `rssKiB` samples the test process after the batch on Linux while response bodies are still retained. It excludes the database process.

For comparisons, keep the dataset and client count fixed and record the commit, Go and PostgreSQL versions and host conditions with the output. Repeat the run to evaluate variation before setting a latency target.

## Concurrent browser table benchmark

Use the [local workload](../scripts/dev/benchmark_tables.py) to compare a compiled server with the same database, user permissions and page size across revisions. It uses the [preview installation check](../scripts/ci/test-go-production.sh) with an explicit `--benchmark` option. With no option the script follows the normal installation, maintenance and restart checks. Hosted CI runs [tests of the measurement code](../scripts/dev/test_benchmark_tables.py). Machine capacity and load timings have no pass threshold in CI.

### Run locally

Use a Linux host with Python 3.10 or newer and a local Docker Engine whose cgroup v2 files are readable under `/sys/fs/cgroup`. A remote Docker daemon or a Docker VM that hides container processes cannot supply these metrics. Reserve a quiet machine for the run. The last stage can occupy most of its CPU. From the repository root, use a clean checkout and a unique local image tag.

```bash
revision=$(git rev-parse HEAD)
image="mpcrm-go:tables-$revision-$$"
docker build --target go-production --build-arg REVISION="$revision" -t "$image" .
bash scripts/ci/test-go-production.sh "$image" --benchmark
```

Repeat with the same image to check variation. For example, on a smaller machine run `bash scripts/ci/test-go-production.sh "$image" --benchmark --clients 1,2,4,8,32 --rows 1000 --seconds 30`. When finished, remove the tag you created with `docker image rm "$image"`.

The script selects a free loopback port starting at 3300 in steps of 100 and creates a fresh Compose project through `scripts/dev/test-up.sh`. Only the server port is published. The project contains the Go preview, PostgreSQL and Redis. Migration runs through the CLI. The exit handler removes the project's containers, network and volumes. The supplied image stays available for repetition. The script accepts no application URL or existing database. Keep local measurements outside the source tree.

### Workload

1. Measure the newly installed services. Register the first administrator, publish three synthetic objects and invite one ordinary user per concurrent client. Assign a read role and Sales group. Create offices, customers and orders using the browser API. Every tenth order lacks the group link and must be excluded. Refresh PostgreSQL planner statistics for the CRM data schema with `vacuumdb --analyze-only` before taking the next idle sample.
2. Read `POST /api/web/records/BenchOrder/query` with session cookies, origin and CSRF tokens. Use the same 100-field orders for both projections. Select 10 or 100 logical fields with respectively 2 or 20 relations, including group membership. Both include a stored expression, a lookup, a rollup and a contact collection. Also request `buyer.phone` and `buyer.office.city`. Sort by rank, rotate among four lower bounds and read the first 200 visible rows without requesting a total.
3. Before each series, verify the returned ranks, field set, computed and related values on all four reference pages. Compare the rows in each response with the matching reference during the run. Cursor contents can vary by session. A failed request, wrong page or empty stage makes the check fail. The output separates HTTP errors, transport failures and invalid results.
4. Each active client continuously issues one request at a time. Start each stage with fresh TCP connections and reuse them within the stage. Stop issuing requests at the deadline, then wait for the in-flight requests to finish. Repeat the lowest concurrency after the highest, followed by up to five seconds idle. This tests immediate recovery and sampled memory retention.

| Stage | Default simultaneous requests | What to compare |
| --- | ---: | --- |
| `low` | 1 | Baseline latency and cost of one page |
| `normal` | 4 | Small concurrent workload |
| `medium` | 8 | Throughput growth and tail latency |
| `high` | 24 | Queueing and resource use near capacity |
| `overload` | 96 | Saturation, timeouts and error rates |
| `recovery` | 1 | Return to baseline after the previous requests finish |

These are scenario names. A host may saturate earlier or later. Look for an increase in p95 with little gain in successful pages per second. Adjust `--clients` to five increasing integers from 1 to 128 to bracket that point, then keep them fixed for comparisons. The defaults are 1,000 orders and 15 seconds per active stage. `--rows` accepts 600 to 100,000, `--seconds` accepts 1 to 600. Allow extra time for one HTTP write per order and registration of every user. All 10-field stages run before the 100-field stages. PostgreSQL buffers and the Go process stay warm across the two series.

### Read the results

The script prints installation progress, JSON lines and a summary table with one row per active stage. The table shows CPU and peak memory for the three services together. Use the JSON lines for individual services and idle periods. The first object identifies the image version, host logical CPU count, per-container limits and workload. Each following object describes one stage. With Bash, enable `set -o pipefail` when piping output so a failing benchmark remains visible to the caller.

| Metric | Interpretation |
| --- | --- |
| `requests`, `errors`, `ok_rps` | Attempts, failure counts by kind and successful pages divided by actual elapsed seconds including final completions. A slow response delays that client's next request. This closed workload cannot predict how far a queue would grow with a fixed external arrival rate. |
| `p50_ms`, `p95_ms`, `p99_ms`, `p100_ms` | Nearest-rank percentiles and maximum for successful requests, measured from the HTTP call through the last body byte. The check of the returned rows is outside this timer. No successful responses yields null latencies. |
| `mean_bytes` | Average successful JSON body without compression. The test bypasses Caddy, public networking, TLS and frontend rendering. Use the [instrumented query matrix](#wide-record-query-measurements-in-go) for SQL counts and timing within an individual request. |
| `resources.*.cores` | Change in Linux `cpu.stat` usage divided by wall time. One core means one logical CPU kept busy throughout the interval. `driver_cores` measures the separate host process that issues requests. |
| `resources.*.mean_mib`, `peak_mib` | Mean and highest sampled `memory.current` minus `inactive_file` in MiB. Samples are about 200 ms apart and can miss short spikes. The total peak uses contemporaneous samples. These values include active file cache and shared database pages charged to the cgroups. They are unsuitable as standalone memory limits or proof of a leak. |

## General Guidelines

Testing verifies that the implementation complies with established requirements, architectural contracts, and expected system behavior, and helps prevent regressions.

The scope of verification depends on the nature of the changes, the criticality of affected mechanisms, their dependencies, and the potential consequences of defects.

Testing is an integral part of development. Contributors are responsible for the correctness of their implementation and the adequacy of the checks they perform.

The same testing rules apply to all contributors, regardless of the tools or implementation methods they use.

## Test Classification

Each test is classified by its type, criticality, and the system mechanisms it covers.

This classification must be accessible to automated tools so that appropriate test suites can be selected.

Test type, criticality, and coverage area are independent characteristics.

### Test Types

- **Unit** — verifies individual functions, classes, components, and isolated mechanisms.
- **Integration** — verifies interactions between components, subsystems, and infrastructure dependencies.
- **Contract** — verifies compliance with contracts between components, subsystems, applications, and external integrations.
- **End-to-End (E2E)** — verifies complete user and system scenarios through actual application entry points.
- **Performance** — verifies performance, resource consumption, scalability, and behavior under load.
- **Operational** — verifies installation, upgrades, migrations, backups, restoration, rollback, and other operational processes.

Regression tests may belong to any test type. Their purpose is to prevent known defects from recurring and previously verified contracts from being broken.

Smoke testing is a compact set of checks that verifies the basic functionality of the system or its individual components. It is not a separate criticality level.

### Criticality

#### P0 — Critical Tests

P0 tests verify mechanisms whose failure may compromise security, cause data loss or corruption, make the application unusable, or significantly compromise system integrity.

These checks include:

- Authentication and credential protection.
- Enforcement of access restrictions and prevention of data leaks.
- Integrity of records, relations, metadata, and configuration.
- Transactional integrity and critical concurrent operations.
- Data preservation during database schema changes.
- Basic application functionality.
- Correct execution of critical background operations.
- Installation, upgrades, migrations, backups, restoration, and rollback.
- Recovery from interrupted critical operations.

Not every test within these subsystems automatically qualifies as P0. Criticality is determined by the consequences of failure in the specific behavior being tested.

#### P1 — Core Tests

P1 tests verify core application functionality and contracts whose violation significantly limits the usability of the product without directly causing critical consequences at the P0 level.

These include primary user scenarios, record operations, system configuration, data views, calculations, workflows, tasks, planning, integrations, and other functional mechanisms.

#### P2 — Additional Tests

P2 tests verify secondary scenarios, additional features, specific aspects of user interaction, and other cases whose failure has a limited impact on system usability.

A P2 classification does not mean that a test is optional or may be ignored when the behavior it verifies changes.

### Coverage Areas

Each test belongs to one or more system mechanisms.

Coverage areas must correspond to the actual responsibility boundaries of subsystems and their architectural documentation.

A test's coverage area is determined by the behavior it verifies, not solely by the location of its source file.

Tests covering interactions between multiple mechanisms must account for all relevant areas they verify.

When architectural changes are made, test classifications and dependency mappings must be updated accordingly.

## Test Coverage

Adequate coverage is primarily determined by the verification of requirements, contracts, invariants, and meaningful system usage scenarios.

Source code coverage is used as a diagnostic metric to identify insufficiently tested areas. No project-wide minimum coverage percentage is imposed.

A high coverage percentage alone does not demonstrate the quality of testing.

Test coverage must account for:

- Primary usage scenarios.
- Invalid and prohibited operations.
- Boundary conditions.
- Access restrictions.
- Interactions between dependent mechanisms.
- Preservation of established invariants.
- Failures, interruptions, and concurrent execution where relevant to the behavior being tested.

Do not create tests solely to increase code coverage metrics.

## Test Suite Organization

The test suite must have a clear structure that makes it possible to locate tests for a particular mechanism, assess existing coverage, and execute the necessary checks without running the entire suite.

Test names must reflect the behavior or contract being verified.

Tests must be readable, maintainable, and sufficiently clear to explain the scenario being verified.

Run `node scripts/ci/test-selection.mjs --inventory` from the repository root to inspect each test entry point, its runner, types, priority, subsystem owners and operational driver. The [test model](../scripts/ci/test-model.mjs) records source boundaries, consumer dependencies, standalone scenarios and explicit classifications. Native runner discovery covers tracked and new test files. An unsupported test entry point fails inventory validation. Add its runner and execution path together. An unclassified scenario in a known runner defaults to P0; file-level selection includes all cases in that file.

The Python suite uses pytest under `app/server/tests`. The client uses Vitest for isolated tests, Node's test runner for the Caddy edge contracts and repository tools, and Playwright for browser fixtures and the live stack. Operational drills in `scripts/ci` exercise release images through the Compose configuration and operator commands.

Shared fixtures, data factories, and supporting mechanisms should be reused when they have equivalent responsibilities and do not conceal important test conditions.

Avoid unnecessary test infrastructure abstractions that make scenarios harder to understand or failures harder to diagnose.

## Creating and Maintaining Tests

Before creating a new test, examine the existing coverage of the relevant behavior.

Prefer updating or extending existing tests when doing so provides adequate verification without introducing duplication.

New tests are created when:

- Previously unavailable functionality is implemented.
- An existing contract or expected behavior changes.
- Insufficient coverage of a significant scenario is identified.
- A defect is fixed whose recurrence would not be detected by existing tests.

When fixing a defect, reproduce it with an existing or new test before implementing the fix whenever possible. The test should detect the original defect and confirm its resolution.

Tests should verify observable behavior and established contracts rather than incidental implementation details.

Do not couple tests to internal component structures, call sequences, or other implementation details unless those details are themselves part of the contract being verified.

When requirements change by agreement, update the corresponding tests.

Tests may be removed when the functionality they verify is removed, the corresponding requirement is withdrawn, or equivalent coverage by other tests has been demonstrated.

Tests must not be removed, disabled, weakened, or given different expected results solely to obtain a successful verification result.

## Isolation and Reproducibility

Tests must produce reproducible results under identical initial conditions.

Whenever possible, tests should be independent of execution order, the results of other tests, and the state left behind by previous runs.

Test environments must use controlled data, configuration, and dependencies.

Do not use production databases, user data, real credentials, or personal infrastructure in automated tests.

Destructive checks must be performed exclusively in isolated test environments.

Tests must release the resources they create or use environments intended to be removed entirely after verification.

Parallel execution must ensure isolation of data and resources or controlled sharing of infrastructure.

### Real Dependencies and Test Doubles

Test doubles, including mocks, stubs, and fakes, may be used to isolate the behavior being tested, simulate external dependencies, and reproduce specific conditions and failures.

Test doubles must not replace verification of mechanisms whose correctness depends on the actual behavior of the relevant infrastructure.

When testing transactions, locking, database constraints, concurrent operations, caching, migrations, and other infrastructure-dependent mechanisms, use real dependencies whenever isolated tests cannot provide sufficient evidence of correctness.

Test implementations must not be used in application runtime paths.

## Test Selection

Test suites are selected by automated tools based on the nature of the changes, test classifications, and dependencies between system mechanisms.

When determining affected areas, account for:

- Modified source files and resources.
- Modified public and internal contracts.
- Direct and indirect dependencies whose behavior may change.
- Shared mechanisms and their consumers.
- Changes to configuration, dependencies, database schemas, and infrastructure.
- Changes to tests and testing tools themselves.

Automated test selection must allow contributors, reviewers, and maintainers to expand the selected test suite.

Mandatory test suites must not be reduced without grounds established by the testing procedures.

If automated tools cannot reliably determine the impact of a change, a broader test suite must be used.

Missing test classifications, unknown dependencies, or failures in test selection tools must not silently exclude necessary checks.

Test selection results must make it possible to determine which checks were selected, executed, or excluded, and the reasons for those decisions.

Changes to test selection tools must undergo their own verification and must not be used to circumvent mandatory requirements.

`node scripts/ci/test-selection.mjs <local|develop|main|release> [base] [--expand]` prints a JSON plan containing selected files, operations, affected subsystems and the reason for each exclusion. Changes propagate to direct and transitive consumers. Shared test infrastructure, unknown paths or an unavailable range expand the plan. A documentation-only PR checks relative links. The main target also exercises the live application for client changes.

Use `node scripts/ci/check.mjs affected <base>` during development. For a focused investigation, `suite docs`, `suite ci`, `suite server` and `suite client` on the same command run individual source suites. Ordinary `pnpm test` reports its reduced local scope when PostgreSQL is unavailable.

### Preflight before a pull request

Before opening a pull request, fetch the current target branch and run focused checks for the modified mechanisms, affected consumers and regression scenarios. Include applicable formatting, linting and type checks.

The complete preflight is normally executed by hosted CI. Local full-suite execution is optional for diagnosis or explicit qualification. To reproduce it on Linux or WSL2, use:

```sh
pnpm preflight main
# For an integration PR
pnpm preflight develop
```

The command defaults to `main`. Supply a comparison revision after the target to reproduce a particular PR, or append `--expand` for every applicable check. The local plan includes staged, unstaged and untracked source changes. Repeat the affected local checks after changing the proposed patch or its target. The GitHub workflow invokes the same executor independently on the proposed merge commit.

Install the [development tools](DEVELOPMENT.md#development-environment), including Node 26, pnpm, uv, Git, Python 3 and Docker Engine with Compose. Preflight installs locked project dependencies, starts private PostgreSQL and Redis on dynamically allocated loopback ports, and runs browser tests in the Playwright image matching the installed package. The browser container for the live stack connects back to the private application on loopback. Missing services, browser binaries, required test execution or integration credentials fail the corresponding step.

Each server test worker receives a private database. To provide PostgreSQL yourself for an integration run, use a disposable cluster whose test role can connect to the maintenance database and create databases. Preflight provisions this role automatically. The shared identity fixture prepares a migrated template and clones it for each scenario requiring committed state; migration and recovery tests still exercise the installer and persistent storage directly. Pytest reports slow calls. Independent execution groups and native test suites continue after failures. Local preflight uses up to four concurrent groups by default; `MP_CRM_CI_JOBS` controls this limit and `MP_CRM_CI_PYTEST_WORKERS` controls pytest workers per group (two locally by default). Logs, the selection plan, JUnit reports and the group summary are retained under `.runtime/ci-*`. Local execution emits progress every 15 seconds, including group state, elapsed duration and native test progress when available. Six pytest shards use deterministic longest-processing-time distribution based on versioned historical timing estimates in `scripts/ci/pytest-weights.json`; unmeasured files receive a median estimate. These estimates affect scheduling only, never test selection. Hosted CI distributes browser fixture specs across up to four independent weighted shards using `scripts/ci/browser-weights.json`. Each selected spec belongs to exactly one shard. Each runner verifies its complete assigned selection. Local preflight retains one browser fixture group to avoid concurrent generation of shared client resources. Live deployment browser tests remain separate and sequential. GitHub allows up to sixteen concurrent check groups. GitHub runs the groups on separate standard runners with matrix fail-fast disabled and retains test evidence for seven days. A test timeout and a preceding Python stack dump bound hanging cases. The disposable integration cluster uses memory-backed storage; the recovery drill uses its own persistent cluster to verify restart behavior. The executor reports elapsed time and removes its Compose projects and temporary image after use.

## Local Development Checks

Local checks are performed after each logically complete block of work and before submitting a pull request for review.

During regular development, verify:

- Modified mechanisms and contracts.
- Directly affected consumers.
- Relevant regression scenarios.
- Applicable type checking, static analysis, formatting, and architectural constraints.

When modifying shared mechanisms, expand the scope of verification to account for their use by other subsystems.

Do not run the full project test suite unless necessary or required by the testing procedures.

Documentation-only changes that do not affect application execution require checks for documentation accuracy and consistency rather than mandatory functional testing.

## Pull Request Checks

Mandatory pull request checks are performed through automated CI.

The required checks depend on the target branch and the nature of the changes.

### Pull Requests into develop

The `develop` branch is intended for integration testing of functionality under development.

Mandatory checks must verify the correctness of affected behavior and the compatibility of changes with other mechanisms and functionality present in the integration branch.

Checks must account for the proposed merge result rather than only the isolated state of the working branch.

The unfinished nature of experimental functionality is not, by itself, grounds for weakening established security, data integrity, or other applicable requirements.

### Pull Requests into main

Changes accepted into `main` must meet stable operation requirements regardless of the results of their verification in `develop`.

In addition to verifying affected behavior, confirm:

- Compatibility with the current stable branch.
- Compliance with affected architectural and public contracts.
- Absence of regressions in related critical mechanisms.
- Basic application functionality when changes affect its execution.
- Correctness of applicable migrations and changes to operational mechanisms.

When breaking changes are introduced, verify the intended transition paths to the new implementation.

Checks must cover the proposed merge result against the current target branch.

Successful pull request checks do not replace mandatory release testing.

Configure `Required pull request checks` as a required check for `main` and `develop`. Pull request CI checks the proposed merge result, verifies the merge direction, and reports a stable check name even when the affected-area plan omits runtime checks. To expand the plan for one pull request, assign the `ci:full` label before a validation-triggering event. Opening, reopening or pushing new commits triggers validation. Label changes and transitions from draft to ready do not trigger duplicate runs. Branch protection and review rules are configured by maintainers on the hosting service.

## User Interface Testing

Install the necessary Playwright browsers with `pnpm --dir app exec playwright install --with-deps chromium firefox webkit` in a disposable runner. Where browser libraries are already installed, omit `--with-deps`. `node scripts/ci/browser-fixtures.mjs [file-fragment ...]` starts a loopback Vite server on a temporary port, supplies the fixture URLs, and stops it after Playwright exits. Record exchange uses generated samples. Chromium is sufficient for most fixtures. The record exchange suite also launches Firefox and WebKit.

The `workflow-editor.html` fixture exercises nested navigation, editor connections, publishing, and human tasks through an in-memory adapter. Use `?publication-error` to check the published error contract and draft recovery. `field-geometry.html` and the card fixtures cover stable field bounds, focus and keyboard behavior, and editor and view controls with synthetic data. These fixtures have no live CRM dependency. The separate `node scripts/ci/lifecycle.mjs runtime <image>` drill checks the real browser and API against a disposable Compose deployment.

The [order and payment integration suite](../app/server/tests/test_order_payments_postgres.py)
publishes five related objects, writes records through HTTP, and checks their stored
totals against an independent calculation in integer cents. It exercises both ways
to aggregate completed payments, captured catalogue prices, and draft payment numbers.
Creation and partial updates validate the selected order line against the proposed
allocation amount, including after another payment changes its balance. Posting
checks every allocation in the payment transaction. The concurrency test uses
two application instances competing for the same outstanding balance.
The [unique field set tests](../app/server/tests/test_unique_field_sets_postgres.py)
exercise racing creates, inverse-side updates and publication over existing data.
The backup HTTP suite checks preview and rejection of an imported duplicate.
The [live allocation picker](../app/client/tests/e2e/payment-allocation.spec.ts)
uses the same [public metadata fixture](../app/client/tests/fixtures/order-payments.json)
in the disposable lifecycle installation. It covers parent references, eligible
positions, preview totals, saving the parent and two allocations, and discarding
both without writing them. It also checks that a rejected save opens the relevant
child form with its draft intact and the rejected relation highlighted.

User interface changes must be verified in the running application, either directly or through browser tests.

Successful builds, static analysis, and isolated component tests are not sufficient evidence of correct user interaction.

When modifying shared components, verify their affected consumers and the different applicable usage contexts.

Checks must account for actual interface behavior, handling of user actions, data state, errors, and access restrictions.

Changes affecting responsive behavior must be verified across the relevant supported screen sizes and interaction methods.

The product owner evaluates significant changes to user-facing behavior and the interface.

User acceptance does not replace engineering verification and is not mandatory for every minor interface fix.

## Release Testing

General release testing requirements are defined in [RELEASING.md](RELEASING.md).

Release test suites are cumulative: each subsequent level includes the mandatory checks of the preceding level.

### PATCH

Perform mandatory baseline release checks and all checks covering mechanisms, contracts, and dependencies affected by changes since the previous public release.

Perform the relevant regression tests, static analysis, build checks, and runtime verification of release artifacts.

P0, P1, and P2 tests are included according to the scope of impact of the changes.

### MINOR

Perform all PATCH-level checks, the complete P0 test suite, and the mandatory operational checks specified in RELEASING.md.

Verify installation, upgrades, migrations, rollback, backups, restoration, and data preservation.

Include necessary performance checks based on the nature of the changes and the established performance criteria for critical mechanisms.

### MAJOR

Perform all PATCH- and MINOR-level checks, together with the entire applicable project test suite across all test types and criticality levels.

A release may proceed only after all mandatory checks have passed and all known causes of test instability have been resolved.

Mandatory MAJOR verification must not be reduced because there are no significant changes compared with the immediately preceding release.

### Pre-release Builds

The required checks are determined by the purpose of the pre-release build and the nature of its changes, in accordance with RELEASING.md.

Pre-release builds may be used for targeted, experimental, and extended verification of individual mechanisms.

Release validation resolves the preceding applicable public version and derives the release type from the candidate manifests. PATCH selects baseline and affected checks, MINOR also includes all P0 checks and operational coverage, and MAJOR selects the full applicable inventory. The first public release always selects the full applicable suite. The pre-release purpose defaults to targeted verification for alpha, integration with P0 coverage for beta, and full qualification for a release candidate. The manual workflow can specify the purpose of a pre-release build. To inspect these plans locally, pass `--release-type=patch|minor|major|prerelease`, `--purpose=targeted|integration|qualification` (for pre-releases), or `--first-public` to the release selector.

The release workflow verifies the pushed candidate digest and commit, then
checks that the image contains the catalog from that source revision. It uses a
fresh directory with only `compose.yaml` and `.env` to verify installation,
writable deployment state, and first administrator registration on the exact
candidate. `0.1.0-alpha.3` starts the maintained protocol with no rollback
target. Its qualification runs the bounded one-time conversion from the
published `alpha.2` with its legacy services running, then verifies administrator
access, volume data, removal of old writers and roles, and retry.

The image catalog defines the compatible release paths. Each declared
historical version resolves to a published Git tag and immutable image digest.
For each supported forward and reverse pair, the workflow selects the exact
image and runs Compose `pull` and `up -d` with the same project and volumes.
After the upgrade, it runs representative application operations on the newer
release. It creates, edits and deletes records, changes relationships, adds an
attachment, publishes configuration, creates a user, and changes an existing
password. It then rolls back against that live state. When an earlier source is
available, it also exercises rollback to an intermediate version that the
instance has yet to run. Check the applied transition and verify the selected
image and release become ready. The older version must read and update the
current state successfully. The verification report records the candidate,
historical image identities and qualified paths. An unavailable image or a
failed path blocks release publication.

When a candidate has a forward path, one scenario pauses the selected installer at the last phase update of its SQL transaction. A second installer must be rejected. The workflow kills the first installer, checks that the active version and receipts still describe the source, removes the test trigger, and repeats `up -d`. The same scenario then verifies that the application can write and preserve current data.

The frozen F7 measurement programs require their own experiment manifest. Their measurement logic and SQL performance regressions run with the source suite.

Before retaining release evidence, the release workflow installs the verified deployment archive in an empty directory and checks administrator initialization, frontend, API and login over HTTPS. Run `node scripts/ci/installed-release.mjs <asset-directory>` to repeat this check with a local release kit.

### Validity of Verification Results

Release verification results must correspond to the exact source revision being released, its dependencies, configuration, and the artifacts being verified.

Previously obtained verification results may be reused only in accordance with RELEASING.md.

## Testing Critical Mechanisms

Critical mechanisms must be tested with consideration for the potential consequences of failures and contract violations.

Security testing must cover permitted and prohibited operations, different access levels, and alternative application entry points.

Data integrity testing must verify that established invariants are preserved during both successful and unsuccessful operations.

Transactional testing must account for atomicity, rollback, partial failures, and the absence of invalid intermediate states.

Testing concurrent and background operations must account for repeated execution, conflicts, interruptions, recovery, processing order, and idempotency where these are part of the established contract.

Testing critical mechanisms must not be limited to successful scenarios.

## Installation, Upgrades, and Recovery

Run `bash deploy/tests/compose-contract.sh` to check the resolved topology
and launcher guards. Run `bash deploy/tests/install-host.sh` for host preflight conflicts, `python3 deploy/tests/installer.py` for terminal dialogue, external service preflight, interrupted installation, private credential delivery and configuration encoding, and `python3 deploy/tests/storage_snapshot.py` for the provider snapshot contract. The installer suite uses pseudo-terminals to check interactive output and ensures initial credentials do not enter redirected standard output or error. Its Compose encoding and real-service checks require Docker Engine with Compose. The real-service case starts disposable PostgreSQL and Redis containers on an isolated network, verifies read-only preflight and database/owner creation, and removes the test resources afterwards. Run `node --test deploy/tests/caddy.test.mjs` with Caddy
on PATH, or set `CADDY_BINARY` to the binary from the Caddy image pinned in
the Python/Vue checkout’s Dockerfile. The edge suite starts isolated Caddy
listeners and exercises production and development routing against controlled
upstreams, including streaming, archive authorization ordering and errors.

Operational checks are performed in environments that reproduce supported installation and operating configurations.

Mandatory scenarios include:

- Clean application installation.
- Upgrading from the previous public release using the applicable supported
  procedure, including a one-time conversion when required.
- Upgrading from all supported migration checkpoints.
- Upgrading through required intermediate versions.
- Correct identification and execution of required migrations.
- Preservation of user data, metadata, and configuration.
- Backup creation and verification of recoverability.
- Rollback to supported previous versions.
- Recovery from failed or interrupted operations.

Supported source versions, migration checkpoints, and recovery methods are determined according to [OPERATIONS.md](OPERATIONS.md) and release metadata.

Rollback testing must account for the actual compatibility of the application,
database, configuration, and other persistent storage states. Exercise writes on
the newer release before rolling back and verify the earlier release against
the resulting state. Check the required reverse migrations and confirm that the
selected version is ready and can read and write the retained data.

For irreversible migrations, verify the intended mechanism for restoring a compatible state from a backup.

Exercise historical backup restoration as a separate recovery scenario.

Run `uv run --project app/server --locked python app/server/scripts/verify_database_recovery.py` to verify PostgreSQL outage handling in an independent backend test project. The test installs a disposable database, verifies readiness, stops PostgreSQL, and observes API shutdown after loss of runtime ownership. It then starts PostgreSQL and checks that a newly admitted API process is healthy in the same container.

## Performance Testing

Measurable performance criteria and corresponding verification conditions must be defined for critical and performance-sensitive mechanisms.

These metrics may include:

- Operation execution times and response latency.
- Throughput.
- Memory and CPU consumption.
- Number of calls to the database and external dependencies.
- Behavior as data volumes and concurrent workloads increase.

Acceptable performance levels and constraints are defined by the corresponding requirements and architectural contracts.

Performance checks are performed when relevant mechanisms change and as part of release verification according to the established procedures.

Results must be compared under equivalent conditions, accounting for the environment, data volume, workload characteristics, and system configuration.

PostgreSQL ACL and SQL baseline tests run with the Python integration suite. For sustained workflow load, use the isolated workload harnesses in `app/server/tests/automation_f7_runtime.py` and `app/server/tests/automation_f7_mixed.py`. Run their `--help` from `app/server` using the pinned Python environment for required fixture and artifact inputs. These harnesses run separately from automated unit tests of their measurement logic.

A single measurement is not sufficient evidence of a performance improvement or regression when results exhibit significant variability.

Significant performance regressions must be investigated and resolved or addressed through an agreed change to the requirements.

## Handling Failed Checks

When a check fails, determine its cause and whether it is related to the current changes.

A failure may result from an implementation defect, a faulty test, invalid test conditions, or a malfunctioning test environment.

Defects introduced by the current changes must be resolved within the current task.

Unrelated defects are recorded in the project issue tracker according to [CONTRIBUTING.md](../CONTRIBUTING.md). Resolving them must not automatically expand the scope of the current task.

Failure of a mandatory check blocks acceptance of changes or release publication, regardless of whether the problem was introduced by the current changes.

Checks may be rerun to diagnose the cause of a failure and verify its resolution.

If the cause was a confirmed infrastructure failure or invalid execution conditions, repeat the check in a correctly configured environment.

Mandatory checks must not be circumvented by repeatedly running them until they happen to pass.

## Flaky Tests

A test is considered flaky when its results vary against the same implementation under comparable execution conditions.

Flakiness is a defect in the test, test environment, or implementation being tested and must be investigated.

Identify and resolve the underlying causes of instability, including:

- Race conditions.
- Incorrect synchronization.
- Dependence on execution order.
- Insufficient data isolation.
- Uncontrolled timing conditions.
- Unstable external dependencies.
- Nondeterministic behavior in the implementation being tested.

Flakiness must not be concealed through unjustified timeout increases, weakened assertions, automatic retries, disabling tests, or deleting tests.

Resolution of the underlying cause must be confirmed through reproducible checks under conditions appropriate to the nature of the identified defect.

Before publishing a MAJOR release, all known causes of instability in the current test suite must be resolved.

## Test Suite Maintenance

The test suite must be maintained alongside the source code and documentation.

When requirements, architecture, contracts, or source code organization change, review the corresponding tests, classifications, and dependencies for accuracy and relevance.

When reviewing the test suite, identify:

- Insufficient coverage of significant requirements and contracts.
- Duplicate and redundant checks.
- Tests covering withdrawn requirements or removed functionality.
- Unjustified dependencies on implementation details.
- Flaky tests.
- Incorrect classifications by type, criticality, or coverage area.
- Excessive execution and maintenance costs.

Test suite optimization must not reduce coverage of significant scenarios or undermine the reliability of verification results.

Changes to test classifications must be justified by the behavior being verified and the consequences of its failure, rather than by a desire to reduce mandatory checks.

## Test Results

Verification results must make it possible to determine:

- The source revision being tested.
- The test suites executed.
- Execution conditions and configuration, where relevant.
- Passed, failed, and unexecuted checks.
- The reasons for excluding individual checks from the applicable test suite.
- Identified limitations and unverified scenarios.

An unexecuted or interrupted mandatory check is not considered successful.

Local verification results must be reported when submitting changes for review. Automated verification results are retained by CI.

Individual test run results and temporary diagnostic materials are not part of the project's canonical documentation.

## Go record page and inverse relation costs

From `mp-backend`, set `MPCRM_TEST_METADATA_DATABASE_URL` to the disposable PostgreSQL fixture. Run the [cost checks](../mp-backend/internal/postgres/records_page_cost_test.go) without other workloads when comparing times.

```sh
go test -count=1 -v -run '^Test(RulePage.*|InverseClear.*|InverseRemovalBudget|BatchFKConflict.*|HeavyPageCost|ScalarPageBound|PageRelationBatchCost|RelatedDisplayFields.*|DraftRelatedDisplayFields|HiddenRecordFieldPublication)$' ./internal/postgres
```

- Check [related display values](architecture/QUERY_API_GO.md#related-display-fields) with repeated targets, two steps, restricted attributes and draft nodes. Compare the SQL counts for one and many roots. Republish a hidden field and verify that both stored values and files become available again when visibility is restored. Run `TestRecordGraphThroughBrowserAndPublicAPI` in `./internal/app` with Redis to cover both transports and private draft revisions.
- Compare statement counts for 1, 10 and 100 rows sharing one rule dependency. Check that the editor state still reflects the related value and that export reads skip presentation rules. The two-hop case varies visibility across roots.
- Compare inverse clears at the same sizes, including statements inside pgx batches. Exercise scoped writers separately. Excessive discovered work must fail before changing links. A failed batched assignment must identify the submitted endpoint and roll back every affected owner.
- Follow the query cursor through 100 rows of 256 KiB each. Compare the PostgreSQL row counts for the body projection with the number delivered. Verify all IDs and payloads, including the final short page.

Use the [wide HTTP matrix](#wide-record-query-measurements-in-go) to check that small scalar projections retain their fast path. To diagnose duplicate serialization, pass `-cpuprofile` and `-memprofile` with private temporary paths and inspect `go tool pprof -alloc_objects` and the CPU profile. The profiles cover setup and client decoding as well as server work. Compare the warm request counters separately.
