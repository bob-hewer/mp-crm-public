# Testing MP CRM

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

Run `node scripts/ci/test-selection.mjs --inventory` from the repository root for the current file inventory. It records the runner, test types, criticality, and covered areas. Where a file covers several scenarios, the inventory uses the highest indicated criticality for selection. Tests with uncertain ownership enter the shared P0 group until their impact is understood. File classifications use suite location, real-service markers, and the mechanism named or imported by the tests.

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

`node scripts/ci/test-selection.mjs <local|main|develop|release> [base] [--expand]` prints the selected suites and runtime indication. Documentation-only changes select link verification. Changes confined to client source or client unit tests select the client and tooling suites, with runtime verification for acceptance into `main`. Server code, shared contracts, operational files, dependency locks, and unknown paths select the broader plan. A missing comparison revision also selects the broader plan.

`node scripts/ci/check.mjs affected <base>` executes the selected local suites. Append `--expand` to run the full static and test suites. `suite docs`, `suite ci`, `suite server`, and `suite client` select individual suites. `test --critical` narrows the source tests to the P0 file selection plus the tooling and web-server contract tests. `--require-integration` makes missing PostgreSQL and Redis test URLs an error. Runtime and browser drills require separate processes and resources as described below.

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

Configure `Required pull request checks` as a required check for `main` and `develop`. Pull request CI checks the proposed merge result, verifies the merge direction, and reports a stable check name even when the affected-area plan omits runtime checks. To expand the plan for one pull request, apply the `ci:full` label. Branch protection and review rules are configured by maintainers on the hosting service.

## User Interface Testing

Install the necessary Playwright browsers with `pnpm --dir app exec playwright install --with-deps chromium firefox webkit` in a disposable runner. Where browser libraries are already installed, omit `--with-deps`. `node scripts/ci/browser-fixtures.mjs [file-fragment ...]` starts a loopback Vite server on a temporary port, supplies the fixture URLs, and stops it after Playwright exits. Record exchange uses generated samples. Chromium is sufficient for most fixtures. The record exchange suite also launches Firefox and WebKit.

The `workflow-editor.html` fixture exercises nested navigation, editor connections, publishing, and human tasks through an in-memory adapter. Use `?publication-error` to check the published error contract and draft recovery. `field-geometry.html` and the card fixtures cover stable field bounds, focus and keyboard behavior, and editor and view controls with synthetic data. These fixtures have no live CRM dependency. The separate `node scripts/ci/lifecycle.mjs runtime <image>` drill checks the real browser and API against a disposable Compose deployment.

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

The default manual release workflow uses the complete source suite and verifies the exact candidate image with an authenticated API and browser lifecycle, backup and recovery. Before retaining release evidence, it installs the verified deployment archive in an empty directory, initializes the administrator and checks the frontend, API and login over HTTPS. Run `node scripts/ci/installed-release.mjs <asset-directory>` to repeat this check with a local release kit and its digest-addressed production image. When a previous public release exists, the workflow restores the old release into a separate project, upgrades the source installation, and compares the candidate database catalogue to a clean installation. The first public alpha has no public upgrade source. Application archive compatibility with existing private installations is assessed separately from public release CI.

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
and launcher guards. Run `bash deploy/tests/install-host.sh` for preflight conflicts and `python3 deploy/tests/installer.py` for the public piped dialogue, secret handling and Compose dotenv round trip. Run `python3 deploy/tests/storage_snapshot.py` to verify the provider snapshot hook contract. Run `node --test deploy/tests/caddy.test.mjs` with Caddy
on PATH, or set `CADDY_BINARY` to the binary from the Caddy image pinned in
[the Dockerfile](../Dockerfile). The edge suite starts isolated Caddy
listeners and exercises production and development routing against controlled
upstreams, including streaming, archive authorization ordering and errors.

Operational checks are performed in environments that reproduce supported installation and operating configurations.

Mandatory scenarios include:

- Clean application installation.
- Upgrading from the previous public release.
- Upgrading from all supported migration checkpoints.
- Upgrading through required intermediate versions.
- Correct identification and execution of required migrations.
- Preservation of user data, metadata, and configuration.
- Backup creation and verification of recoverability.
- Rollback to supported previous versions.
- Recovery from failed or interrupted operations.

Supported source versions, migration checkpoints, and recovery methods are determined according to [OPERATIONS.md](OPERATIONS.md) and release metadata.

Rollback testing must account for the actual compatibility of the application, database, configuration, and other persistent storage states.

For irreversible migrations, verify the intended mechanism for restoring a compatible state from a backup.

Starting a previous application version without confirming its correct operation against the restored or migrated data state does not constitute a successful rollback.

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
