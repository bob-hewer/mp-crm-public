# Releasing MP CRM

## Go backend preview

The [Go backend workflow](../.github/workflows/go-backend.yml) builds a Linux amd64 preview on the refactoring branches. This temporary CI artifact has no frontend. The workflow creates no release, registry push, deployment or update channel entry. Its `preview-<commit>` build identifier records the tested Git SHA independently of the product version.

Choose a successful run with a green `verify` job. Download `mpcrm-go-preview-linux-amd64-<commit>` from the run's **Artifacts** section within seven days. Extract it into an empty directory and verify both archives there.

```sh
sha256sum -c SHA256SUMS
tar -xzf mpcrm-linux-amd64.tar.gz
./mpcrm version
docker image load -i mpcrm-go-image-linux-amd64.tar.gz
```

The [build script](../scripts/ci/build-go-preview.sh) extracts the executable directly from the tested `mpcrm-go:preview-<commit>` image. The binary archive includes the license. The image includes CA certificates, timezone data and `rclone`. Native execution uses the [Go service settings](../mp-backend/README.md#environment-variables) and requires those runtime dependencies on the host.

The image starts `mpcrm start` without a development installer. On empty volumes it waits with the private CLI available and the healthcheck failing. Once the container is running, use `docker exec <container> mpcrm migrate status` and, for `required`, `docker exec <container> mpcrm migrate --start`. Wait for healthy status after that command. See [migrations and maintenance](../mp-backend/README.md#migrations-and-maintenance) for recovery.

To test the imported image with an isolated, disposable installation, run `bash scripts/ci/test-go-production.sh mpcrm-go:preview-<commit>` from the matching checkout, substituting the full commit hash. The [test configuration](../scripts/ci/go-production.compose.yaml) uses Docker Compose, Python 3 and a private state volume. It removes its containers and data on exit. Use it only with test data.

## General Guidelines

A release is a published, identifiable, and verified version of the product intended for distribution and installation.

The project owner or authorized maintainers determine when to release, which changes to include, and which version number to use in accordance with the project's versioning policy.

Accepting changes into `main` does not automatically trigger a release. The stable branch may contain accepted changes that have not yet been published.

Release preparation, verification, and publication are performed using automated tools. The decision to publish a release is made by a maintainer.

Release publication and application deployment are independent operations.

## Versioning

MP CRM uses the `MAJOR.MINOR.PATCH` version format with its own versioning policy. Version numbers follow the SemVer format, but the rules for incrementing version components differ from strict Semantic Versioning.

The version number reflects the nature of the changes, the significance of the product milestone, and the corresponding scope of mandatory release verification.

### PATCH

PATCH releases are intended for product maintenance:

- Bug fixes.
- Minor performance improvements and internal changes.
- Small, backward-compatible additions to existing functionality.
- Minor improvements to the user interface and user experience.
- Backward-compatible dependency updates.

A PATCH release must not contain breaking changes or irreversible migrations of data, database schemas, or configuration.

PATCH releases are published as needed, potentially several times a day.

### MINOR

MINOR releases are the primary feature releases of the product.

Increment the MINOR version when releasing:

- Substantial improvements to existing functionality.
- New functionality beyond minor additions.
- Breaking changes to existing functionality or public contracts.
- Irreversible migrations of data, database schemas, or configuration.
- Significant architectural changes.
- A substantial accumulation of changes requiring extended verification.

Any breaking change or irreversible migration requires at least a MINOR version increment.

When MINOR is incremented, PATCH is reset to zero.

Breaking changes must be clearly identified in the changelog and accompanied by the necessary upgrade and migration information.

During active development, the intended release cadence is approximately one MINOR release per week. Multiple MINOR releases may be published within a week when appropriate. This cadence is a guideline rather than a mandatory schedule and does not override release readiness requirements.

### MAJOR

A MAJOR version increment marks a significant strategic or product milestone in the development of MP CRM.

Reasons for incrementing MAJOR may include:

- Transitioning to a new stage of the product lifecycle.
- Moving from public beta to a stable release.
- Introducing substantial functionality that fundamentally expands the product's capabilities and value.
- Significant changes to the architecture or overall product concept.
- Reaching a meaningful level of product maturity through changes accumulated since the previous MAJOR release.
- Other strategic or marketing decisions made by the product owner.

A MAJOR version increment does not require breaking changes. Conversely, breaking changes alone do not necessarily require a MAJOR version increment.

The significance of a new milestone may be determined by the cumulative changes since the previous MAJOR release rather than only the changes since the immediately preceding release.

MAJOR may be incremented without substantial additional functional changes if the product has already reached the corresponding milestone.

The decision to increment MAJOR belongs to the product owner. Automated tools and contributors may recommend a MAJOR version increment but must not independently determine strategic product milestones.

When MAJOR is incremented, MINOR and PATCH are reset to zero.

All mandatory MAJOR release checks must be completed regardless of the scope of changes since the preceding release.

## Compatibility Criteria

Compatibility is assessed against the previous public release, not against intermediate builds or the current state of `develop`.

Compatibility assessments must account for existing public contracts, user data, configuration, configured business processes, integrations, and environment requirements.

### Breaking Changes

Breaking changes are changes that violate existing supported contracts or require adaptation of existing configurations, integrations, or processes.

| Area                 | Examples of breaking changes                                                                                                           |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| API                  | Removing methods, changing existing request or response contracts, or changing operation semantics.                                    |
| Metadata             | Changing object, field, relation, or other resource definition formats in ways that require existing configurations to be transformed. |
| Database             | Irreversible changes to the structure or contents of stored data.                                                                      |
| Automation           | Changes to trigger, node, action, or expression contracts that disrupt previously configured workflows.                                |
| Calculations         | Changes to the semantics of existing formulas, functions, lookups, or rollups that violate established contracts.                      |
| Access control       | Changes to the permission model that require existing roles and policies to be revised.                                                |
| Configuration        | Removal or incompatible modification of supported configuration settings and environment variables.                                    |
| Infrastructure       | Changes to environment requirements that force administrators to adapt existing infrastructure.                                        |
| User-facing behavior | Fundamental changes to application behavior that disrupt existing configured business processes.                                       |

The availability of an automated migration or another adaptation mechanism does not, by itself, make a change backward-compatible.

### Changes That Are Not Inherently Breaking

The following changes are not considered breaking changes provided that supported contracts are preserved:

- Internal code refactoring, regardless of its scope.
- Changes to internal architecture.
- Replacement of libraries and internal mechanisms.
- Addition of backward-compatible functionality.
- Addition of optional parameters and settings.
- Changes to internal interfaces not intended for external use.
- Correction of behavior that contradicts established requirements.
- Visual changes and improvements to the user experience.

The nature and scope of such changes may independently justify a MINOR version increment even when compatibility is preserved.

### Migration Compatibility

Migrations are classified according to their impact on data, existing contracts, and the ability to safely return to the previous version.

Compatible migrations with a verified, safe rollback path are permitted in PATCH releases if the remaining changes meet the PATCH release criteria.

Migrations that prevent data-preserving rollback or may irreversibly modify or destroy data require at least a MINOR version increment.

### Release Classification

A release is classified based on all changes included in it.

A single breaking change or irreversible migration is sufficient to disqualify a set of changes from being released as a PATCH.

Contributors must identify and disclose breaking changes and required migrations when preparing pull requests.

The final release classification and version number are determined by a maintainer in accordance with the established rules. Individual contributors must not independently increment the product version while developing separate changes.

## Public Releases and Pre-release Builds

### Public Beta

All public versions with a zero MAJOR component (`0.x.y`) belong to the public beta stage.

Public beta releases use ordinary version numbers without additional suffixes.

Examples:

- `0.1.0`
- `0.1.1`
- `0.2.0`

During public beta, existing contracts may change provided that MINOR is incremented and breaking changes are documented.

The transition to the first stable version of the product is marked by the release of `1.0.0`.

### Stable Releases

Public versions starting with `1.0.0` that do not have a pre-release suffix belong to the stable release channel.

Stable status does not eliminate the need to account for documented breaking changes when upgrading between MINOR and MAJOR versions.

### Pre-release Builds

Pre-release builds may be published for development, experimentation, and testing of upcoming versions using the following suffixes:

- `alpha.N` — experimental builds.
- `beta.N` — builds intended for feature testing.
- `rc.N` — release candidates.

Pre-release numbering starts at one and increments within the corresponding target version and testing stage.

Examples:

- `0.2.0-alpha.1`
- `0.2.0-beta.1`
- `0.2.0-beta.2`
- `0.2.0-rc.1`
- `0.2.0-rc.2`
- `0.2.0`

Pre-release builds have lower version precedence than the corresponding public release without a suffix.

The use of pre-release suffixes is independent of the overall product lifecycle stage. Experimental and pre-release builds may also be published after the product reaches its first stable version.

Intermediate changes may be distributed exclusively as pre-release builds without publishing the corresponding public release.

Publishing a pre-release build does not require publishing its corresponding public release. The target version may be revised if the planned release scope changes.

Pre-release builds are not included in the regular public release update channels.

## Component Version Consistency

MP CRM has a single canonical product version.

Server and client component versions, installation materials, Docker images, and other release artifacts must correspond to the product version.

Automated tools convert the canonical product version into the formats required by the respective tools and ecosystems.

Node.js uses a SemVer-compatible format. Python uses a PEP 440-compatible format.

Examples:

| Product version | Node.js         | Python     |
| --------------- | --------------- | ---------- |
| `0.2.0`         | `0.2.0`         | `0.2.0`    |
| `0.2.0-alpha.1` | `0.2.0-alpha.1` | `0.2.0a1`  |
| `0.2.0-beta.2`  | `0.2.0-beta.2`  | `0.2.0b2`  |
| `0.2.0-rc.3`    | `0.2.0-rc.3`    | `0.2.0rc3` |

Version changes must be performed centrally, updating all relevant files and build metadata.

Release preparation, build, installation, upgrade, and version comparison tools must correctly handle both ordinary versions and pre-release versions.

Versions must be compared using their numeric components and pre-release precedence rules rather than ordinary string comparison.

## Release Preparation

Public releases are based exclusively on changes accepted into `main` in accordance with [CONTRIBUTING.md](../CONTRIBUTING.md).

The `develop` branch is not a source of public releases.

Release preparation includes:

1. Determining the release scope and version number.
2. Identifying the required verification, migrations, and upgrade scenarios.
3. Automatically creating a release working branch from the current `main` branch.
4. Updating the version number across all relevant components.
5. Preparing the section for the upcoming version in CHANGELOG.md.
6. Preparing the required release metadata and installation materials.
7. Opening a pull request into `main`.
8. Reviewing and accepting the pull request by an authorized maintainer.
9. Identifying the exact source revision to be released.
10. Performing the required release verification, building the artifacts, and publishing the verified artifacts.

Release changes must follow the general rules for branches, pull requests, and verification.

Acceptance of unrelated changes into `main` is suspended during final release verification and publication. Development may continue in independent working branches.

If the revision intended for release changes, verification results must be updated according to the nature of the changes and the release testing requirements.

From a clean `main` checkout, run `pnpm release:prepare <version>` to create the release branch and update the component manifests and Python lock. Write the release's `## <version>` section in CHANGELOG.md, optionally followed by ` - YYYY-MM-DD`, and submit the branch for review. The workflow derives publication notes from that exact section.

## Release Testing

Test organization, classification, criticality, and execution procedures are defined in [TESTING.md](TESTING.md).

The scope of mandatory release verification depends on the type of release and the nature of the included changes.

The scope of changes is determined relative to the preceding applicable public release and includes all changes contained in the new version.

### PATCH Release Verification

Before publishing a PATCH release, complete the following:

- Mandatory baseline release checks.
- Static checks of affected components.
- Tests of all modified mechanisms.
- Tests of directly affected dependencies, consumers, and contracts.
- Regression tests for the defects being fixed.
- Verification of installation, upgrade, data storage, and migration mechanisms if they are affected by the release.
- Build and runtime verification of the release artifacts.

Mandatory verification must cover the entire release scope, not only the most recent changes.

The full project test suite is not mandatory for every PATCH release unless required by the nature of the changes or the testing procedures.

### MINOR Release Verification

Before publishing a MINOR release, complete all checks required for PATCH releases, as well as:

- The complete test suite for critical system mechanisms.
- Data integrity and preservation checks.
- Verification of database schema, metadata, and configuration changes.
- Verification of required migrations.
- Clean installation tests.
- Upgrade tests from supported previous versions, including any required sequences of intermediate upgrades.
- Rollback tests to supported previous versions.
- Backup and restoration tests.
- Verification of installation and operational tools.
- Recovery tests for failed or interrupted installations, migrations, and upgrades.

The specific set of critical tests and the version compatibility test matrix are defined in TESTING.md.

### MAJOR Release Verification

Before publishing a MAJOR release, complete all checks required for PATCH and MINOR releases, along with the entire applicable project test suite.

A MAJOR release may be published only after all mandatory checks have passed.

This requirement applies regardless of the scope of changes since the preceding public release, including cases where MAJOR is incremented to mark a cumulative product milestone.

Tests must not be excluded, disabled, or weakened to obtain a superficially successful result.

Existing tests may be modified when correcting a justified defect in the tests themselves or when the requirements and contracts they verify have been changed by agreement.

### Pre-release Build Verification

The scope of verification for a pre-release build depends on its purpose and development stage.

Verification results from pre-release builds may be reused during public release preparation if they establish the correctness of the exact source revision, corresponding artifacts, and applicable verification conditions.

A successfully verified pre-release build does not waive the mandatory checks required for a public release.

### Reusing Verification Results

Previously obtained verification results may be reused if their applicability to the following has been established:

- The exact source revision being released.
- The applicable set of checks and their configuration.
- The corresponding dependencies and execution conditions.
- The release artifacts being verified, where the checks apply directly to those artifacts.

Verification results from a different revision or artifact must not be used as evidence of the correctness of the version being released.

Failure of any mandatory check blocks release publication.

## Migrations and Version Compatibility

The product version number is not the sole source of information about the state of an installed application or its required migrations.

Installation and upgrade mechanisms must account for the actual state of the database, configuration, internal storage, and applied migrations.

Migrations must have their own stable identifiers and a defined execution order. Applied migrations and the current state of the corresponding mechanisms must be recorded by the system.

Each release must provide sufficient machine-readable information to determine:

- The product version and corresponding source revision.
- Versions and identifiers of release artifacts.
- Supported source versions for upgrades.
- Required migrations and their execution order.
- Backup requirements.
- Supported rollback and recovery methods.
- Breaking changes and upgrade restrictions.

Version compatibility and migration execution order must not be inferred solely from the components of the version number.

Within supported upgrade scenarios, the upgrade process must account for all necessary transitions between the installed and target versions, regardless of how many releases the user has skipped.

Deployment rollback preserves the current database, configuration, and attachments. A rollback is supported only when every change made after the upgrade can be retained. Restoring a historical backup is a separate recovery procedure. Recovery instructions account for changes made after the backup was created.

The maintained Compose installer uses separate operator-managed backups. A
future forward installer may take one verified snapshot of the database and
current system state before installation work begins. If the operation is
retried, it keeps the original snapshot. A successful installation deletes that
snapshot. An operator can take a separate backup before an irreversible migration.

`0.1.0-alpha.3` establishes the first compatibility chain with an empty
rollback matrix. `alpha.1` and `alpha.2` require the
[legacy upgrade procedure](OPERATIONS.md#upgrading-from-alpha1-or-alpha2).
Before releasing `0.1.0-alpha.4`, verify the first supported pair. Upgrade from
`alpha.3`, exercise the application and save changes on `alpha.4`, then roll back
to `alpha.3`. Verify that the required migrations apply in each direction, the
selected image becomes ready, and the earlier version can read and write the
current data. For each later release, verify both directions for every supported
pair in the chain, including skipped versions. See the
[release test procedure](TESTING.md#pre-release-builds).

If a feature changes schema or metadata in a way that prevents a data-preserving
rollback, document the forward transition and decide the rollback policy during
feature design. An incompatible change may begin a new chain. Publish each
release's supported paths with its release notes. The artifact evidence records
the protocol, rollback floor, catalog checksum and declared compatibility graph.
The selected image provides executable packages and the installed directory
retains them for older installers. See
[deployment transactions](architecture/TRANSACTIONS.md).

Technical migration contracts are described in the corresponding architectural documentation. Upgrade, backup, and recovery procedures are defined in [OPERATIONS.md](OPERATIONS.md).

## Building Release Artifacts

Release artifacts must be built from the exact source revision intended for publication.

A public release includes:

- A Git tag corresponding to the release version.
- A GitHub Release.
- Docker images published to GitHub Container Registry.
- Ready-to-use deployment files and tools for the corresponding version.
- Release metadata.
- Release notes and necessary upgrade information.

Release artifacts must be uniquely identifiable and correspond to the same product version and source revision.

Checks that apply directly to release artifacts must be performed against the same artifacts that will be published.

A verified release artifact must not be rebuilt and replaced with a new, unverified artifact before publication.

Docker images must be identified by their immutable digests in addition to version tags.

The deployment archive contains the canonical production Compose file, its HTTPS and external service network overlays, the blank `.env.example`, manual installation instructions, the release's management and verification tools, and the license. Caddy reads its configuration from the matching image. The generated `deploy/release.json` records the product version, Git commit and immutable image reference. Operators select the repository and version tag in `.env`. No checkout or development tools are required on the production host.

The installer obtains the list of published versions from GitHub Releases. The default `latest` resolves to the newest published stable version and pins its verified digest. When only public betas or previews are available, the operator selects an exact version. A version with an `alpha.N`, `beta.N` or `rc.N` suffix requires explicit selection. An empty catalogue means that installation from published images is unavailable.

For a selected version, the installer verifies the GitHub asset digests of `release-artifact.json`, `mp-crm-<version>-deployment.tar.gz` and its `.sha256` file. It checks the archive against the CI evidence and compares the embedded manifest to the evidence before activating the operational files. The publication workflow retains the extracted-and-verified archive from validation.

For an isolated pre-publication drill, build the production target with the release build argument and OCI revision and version labels in a committed test checkout. Record its repository digest in the same image evidence format used by the validation workflow. A local Docker Engine with a loaded digest or a loopback registry can supply the image. Package a `localhost:<port>/mp-crm@sha256:…` reference using `node scripts/ci/release-bundle.mjs <evidence.json> <asset-directory> --local-registry`. Run the production installer with `MP_CRM_RELEASE_ASSETS` pointing to that trusted directory. Local evidence and its checksum must come from a trusted builder. Public release verification accepts only the project’s GHCR repository.

## Publication

### Git Tags

Git tags for public releases use the `v` prefix.

Examples:

- `v0.2.0`
- `v0.2.1`
- `v1.0.0`

The tag must point to the exact verified source revision.

Pre-release builds may use tags with the corresponding suffix, such as `v0.3.0-rc.1`.

Published version tags must not be moved, reused, or replaced.

### Docker Tags

Each published image receives a tag corresponding to the exact product version.

The following release channel tags are also used:

- `latest` — the most recently published stable release.
- `beta` — the most recently published public beta release.

The `latest` tag is not used before the first stable release, `1.0.0`.

Pre-release builds receive their own version tags with the corresponding suffixes and must not replace images available through `latest` or `beta`.

Published version-specific tags are immutable. Release channel tags are updated after the corresponding versions have been successfully published.

### GitHub Releases

Each public version must have a corresponding GitHub Release.

Public beta releases and pre-release builds distributed through GitHub Releases are marked as Pre-release.

Stable releases are published without the Pre-release designation.

Release titles must include the product version number.

Release notes are based on the corresponding section of CHANGELOG.md and must include significant changes, breaking changes, upgrade requirements, and known limitations where applicable.

Automatically generated lists of pull requests and contributors may supplement the release notes but must not replace a meaningful description of changes.

### Publication Integrity

Publication may proceed only after all mandatory checks have passed and the consistency of all release materials has been verified.

Release tools must support safe recovery from partially completed or interrupted publication.

A release must not be presented as fully available for installation until all required artifacts and metadata have been published.

If publication fails, incomplete operations may be retried using the same source revision and verified artifacts.

A published version is immutable. Corrections to its source code, installation materials, or other versioned artifacts require a new release.

Previously published version contents must not be silently replaced.

After the release branch is accepted, run **Validate release on main** for that revision. It builds the production candidate once, verifies the image by digest, and records the image, deployment archive, checksum, and source revision in one evidence artifact. Run **Publish GitHub Release** separately from the same `main` revision. Publication verifies that evidence before creating missing version references, uploads the exact verified files to a draft, and publishes the draft once the asset digests match. If publication is interrupted, set the publication workflow's `validation_run` input to the original validation `RUN_ID:ATTEMPT`. This reuses the validated digest and files even after another validation run. A previously verified digest or uploaded asset is an immutable part of that version.

Publication uses the GitHub release ID returned by creation for asset uploads, state checks, and publishing. It does not depend on the general release list immediately reflecting those writes. Read-only checks briefly retry a missing release or incomplete draft state; conflicting metadata or asset digests stop publication immediately. Failed writes are recovered by rerunning publication with the same verified artifacts.

## Integration Branch Lifecycle

The `develop` branch is used for integration testing and is not a mandatory intermediate stage for accepting changes into `main`.

During active development, `develop` may be synchronized with `main` through regular pull requests and merge commits.

### After PATCH Releases

The existing history and contents of `develop` are retained.

The branch is synchronized with the current `main` branch while preserving ongoing and experimental development.

### After MINOR and MAJOR Releases

Publication of a MINOR or MAJOR release without a pre-release suffix begins a new integration testing cycle.

The `develop` branch is rebuilt from the exact released revision.

The rebuilding procedure includes:

1. Identifying active unfinished working branches and changes that must be preserved.
2. Ensuring that all changes to be preserved remain available independently of the history of `develop`.
3. Determining the state of local and remote environments running the previous integration version.
4. Rebuilding `develop` from the released version.
5. Restoring the required branch restrictions and protections if they were temporarily modified.
6. Reintegrating active working branches through pull requests as needed.

Rebuilding `develop` must not result in the loss of unfinished changes or user data.

The state of the database and other persistent storage in testing environments must be reconciled with the new integration branch baseline.

Destructive operations on testing environments must account for their purpose and data preservation requirements.

Rebuilding `develop` is not mandatory for pre-release builds. It may be performed at a maintainer's discretion upon reaching a significant technical or product milestone.

Rebuilding `develop` is a separate, controlled maintainer operation. It does not grant contributors permanent permission to rewrite the history of protected branches.

## Distribution and Updates

Published releases must provide sufficient information to discover available versions, obtain the corresponding artifacts, and determine whether an existing installation can be upgraded.

Update discovery mechanisms must distinguish between stable releases, public beta releases, and pre-release builds.

Existing installations must not be automatically switched to pre-release builds without explicit selection of the corresponding channel or version.

Publishing a release must not automatically trigger deployment or upgrades of user or production installations.

Installation and upgrades are initiated by the administrator of the corresponding application instance.

Automated release delivery mechanisms may provide update discovery, retrieval of required artifacts, and execution of administrator-initiated upgrade procedures.

Internal testing environments may use separate automated deployment processes that are unrelated to updates of user installations.

Installation, upgrade, backup, and recovery procedures are defined in [OPERATIONS.md](OPERATIONS.md).
