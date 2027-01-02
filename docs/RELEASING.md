# Releasing MP CRM

## Application image and deployment archive

From a clean source revision, build the full application with Docker BuildKit. Use a Git archive as the build context so Docker never traverses local installation data. The [production target](../Dockerfile) packages the Go executable, CA certificates, timezone data, rclone, Caddy and compiled React client. The directory initializer, server, one-shot installer and proxy use the same image. Node, Vite and Go compilers stay in build stages.

```sh
version="$(node -p 'require("./package.json").version')"
git archive --format=tar HEAD | docker build --target production \
  --build-arg REVISION="$(git rev-parse HEAD)" \
  --build-arg PRODUCT_VERSION="$version" \
  --label org.opencontainers.image.version="$version" -
```

[Release validation](../.github/workflows/ci.yml) runs manually on `main`. It validates the version, release notes and planned tests, builds the candidate once and verifies its digest and revision. The [archive builder](../scripts/ci/release-bundle.mjs) takes operational files from the same Git commit, fills the image repository and version tag in the environment template, retains the candidate digest in the evidence and supplies the archive, checksum and release evidence. CI extracts it with [the installer](../deploy/release.py) into a fresh directory and verifies the installed application before making verification evidence available. The package includes the [volume transfer tool](../deploy/migrate-data.py) and the original production template alongside the operational Compose file. The installer checks that the two copies match before extraction completes. Publishing remains a separate [maintainer action](../.github/workflows/publish-release.yml).

The [deployment catalog](../deploy/go-production/catalog.json) keeps the reversible image change between alpha.3 and alpha.4. Earlier installers are incompatible. The [update to alpha.7](../deploy/INSTALL.md#update-to-alpha7) accepts alpha.3 through alpha.6. Every source requires a backup and separate file store copies. Alpha.7 starts a forward-only release transition: alpha.6 to alpha.7 adds no database migration, but rollback to any earlier release is unsupported because earlier clients may not understand formula settings. Recovery requires restoring the pre-upgrade backup and file stores in a separate installation. The alpha.5 to alpha.6 step also keeps the existing schema and metadata and is forward-only because the older client validates display settings strictly.

For alpha.3 and alpha.4 the upgrade still includes the migration introduced in alpha.5. The catalog entry `alpha5-access-and-records` identifies the installation migration performed by `mpcrm migrate --start`. The installer checks the stored schema and metadata to determine the required changes. The [installation service](../mp-backend/internal/app/installation.go) performs these steps in order.

1. Read the existing file and webhook keys. Publish CRM metadata and the record schema. This updates [General and delegated permissions](architecture/ACL.md#role-templates-creation-and-migration), task visibility and assignments, [Task protection](architecture/GO_METADATA.md#factory-protection), card defaults and reverse relations. The publication adds operation history, comment revisions, [task column rule storage](OPERATIONS.md#kanban-and-saved-views), [search documents](architecture/GO_METADATA.md#global-search-fields), [named actions](architecture/GO_WORKFLOWS.md#named-actions), accepted launch settings, [webhook rules and receipts](architecture/GO_WEBHOOKS.md#named-actions), HTTP quotas and delivery alerts.
2. Upgrade the job queue for per-address delivery ordering and ensure the recurring maintenance jobs exist.
3. Upgrade file storage for [provider sign-in](architecture/GO_STORAGE.md#storage-provider-sign-in) while preserving connections and assignments.
4. Bind and verify the session store against the installation identity. Recheck the completed installation in read-only mode before starting services.

[Settings saved in CRM](ARCHITECTURE.md#installation-variables) take precedence over the corresponding process inputs. The first save creates the encrypted accepted settings and a separate key in private installation state. Neither file is a prerequisite for migrating an older release. Recover the previous version only with its [pre-upgrade backup](OPERATIONS.md#backup-and-recovery), original images and matching file stores.

The [upgrade drill](../scripts/ci/upgrade-drill.mjs) resolves each published source archive and image, stages the target tag in a disposable loopback registry and records [verification for each route](TESTING.md#installation-upgrades-and-recovery). The drill compares the catalog embedded in the candidate image with the source catalog. The release evidence in `release-artifact.json` records its digest.

The drill uses one authenticated GitHub release listing for the matrix. It downloads the public deployment archive, checksum and `release-artifact.json` once per source version without sending credentials to the download host. Before each route it verifies all three files against their GitHub SHA-256 digests, runs `deploy/release.py unpack` in a fresh directory and checks the packaged commit and image against the resolved tag. The temporary downloads are removed on completion or failure.

### Beta.1 upgrade

The alpha.7 → beta.1 edge is forward-only. The new migration identifier `beta1-postgres-catalog-and-task-reminders` covers the [PostgreSQL catalog conversion](OPERATIONS.md#catalog-migration) and the nullable `Task.reminderOffsets` field. The standard installer applies all pending changes in one `mpcrm migrate --start`, including the alpha.5 changes on alpha.3 and alpha.4. Follow the [backup and recovery instructions](../deploy/INSTALL.md#update-to-beta2) for every source.

### Beta.2 upgrade

The deployment catalog ends at beta.2. The beta.1 → beta.2 transition requires a verified backup and separate file store copies. It preserves the database schema and catalog. Earlier clients may reject new object and appearance settings. Use the [documented recovery procedure](../deploy/INSTALL.md#update-to-beta2) to restore the source installation.

Run `node --test scripts/ci/upgrade-drill.test.mjs scripts/ci/upgrade-compose.test.mjs` to check the matrix with controlled inputs. **Release validation must still run the real Compose upgrade drill against the candidate.** The matrix includes 15 historical scenarios and six direct upgrades from alpha.3 through beta.1. The beta.1 route must preserve the catalog and schema across interruption and restart without a migration. Each direct alpha upgrade must survive interruption with migration pending, preserve the custom object in PostgreSQL, retire its legacy file, retain an existing task reminder and persist a second reminder through a fresh start without another migration.

## Go backend preview

The [Go backend workflow](../.github/workflows/go-backend.yml) builds a Linux amd64 preview for applicable pull requests into `main` or `develop`. This temporary CI artifact has no frontend. The workflow creates no release, registry push, deployment or update channel entry. Its `preview-<commit>` build identifier records the tested Git SHA independently of the product version.

Choose a successful run with a green `Linux amd64 backend preview` job. Download `mpcrm-go-preview-linux-amd64-<commit>` from the run's **Artifacts** section within seven days. The artifact includes the executable archive `mpcrm-linux-amd64.tar.gz`, the image archive `mpcrm-go-image-linux-amd64.tar.gz` and checksums for both in `SHA256SUMS`.

The [build script](../scripts/ci/build-go-preview.sh) extracts the executable directly from the tested `mpcrm-go:preview-<commit>` image. The binary archive includes the license, the [host backup CLI](OPERATIONS.md#backup-and-recovery) and its Redis and Compose helpers. Keep the directory structure intact. CI extracts this archive and exercises recovery with the packaged scripts before publishing either artifact. The image includes CA certificates, timezone data and `rclone`. Native execution uses the [Go service settings](../mp-backend/README.md#environment-variables) and requires those runtime dependencies on the host.

See [installing a preview](../deploy/INSTALL.md) for verification commands, a disposable smoke test and an isolated installation with explicit migrations. The [Go CLI](architecture/GO_CLI.md) controls startup, migration and maintenance.

The following sections define project policy for public releases. The Go preview workflow stops after verifying and packaging the backend. A green run alone cannot qualify a public release.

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

PATCH releases cover the following maintenance work.

- Bug fixes.
- Minor performance improvements and internal changes.
- Small, backward-compatible additions to existing functionality.
- Minor improvements to the user interface and user experience.
- Backward-compatible dependency updates.

A PATCH release must not contain breaking changes or irreversible migrations of data, database schemas, or configuration.

PATCH releases are published as needed, potentially several times a day.

### MINOR

MINOR releases are the primary feature releases of the product.

The following changes call for a MINOR version increment.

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

A MAJOR version increment can mark any of the following milestones.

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

The following changes are compatible when they preserve supported contracts.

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

Examples of public beta versions include `0.1.0`, `0.1.1` and `0.2.0`.

During public beta, existing contracts may change provided that MINOR is incremented and breaking changes are documented.

The transition to the first stable version of the product is marked by the release of `1.0.0`.

### Stable Releases

Public versions starting with `1.0.0` that do not have a pre-release suffix belong to the stable release channel.

Stable status does not eliminate the need to account for documented breaking changes when upgrading between MINOR and MAJOR versions.

### Pre-release Builds

Use the following suffixes for development, experimentation and testing of upcoming versions.

- `alpha.N` — experimental builds.
- `beta.N` — builds intended for feature testing.
- `rc.N` — release candidates.

Pre-release numbering starts at one and increments within the corresponding target version and testing stage.

A typical sequence progresses from alpha builds to release candidates and then to a public release.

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

For a release, build tools must carry the canonical version into the corresponding artifacts and make the source revision identifiable. The preview binary reports `preview-<commit>` via `mpcrm version`. The [application image build](../Dockerfile) checks the private React package version against the root manifest. A supplied `PRODUCT_VERSION` must match both. This build argument selects Vite's `release` mode and sets the Go version. Without it, the [About dialog](architecture/CLIENT_RUNTIME.md#application-updates) labels the client as a local build, as it does in development and during a plain `vite build`.

Version changes must be performed centrally, updating all relevant files and build metadata.

Release preparation, build, installation, upgrade, and version comparison tools must correctly handle both ordinary versions and pre-release versions.

Versions must be compared using their numeric components and pre-release precedence rules rather than ordinary string comparison.

## Release Preparation

Public releases are based exclusively on changes accepted into `main` in accordance with [CONTRIBUTING.md](../CONTRIBUTING.md).

The `develop` branch is not a source of public releases.

Maintainers follow these steps to prepare a release.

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

The refactoring workflow does not prepare a release branch, edit product versions or publish deployment materials. On clean `main`, `pnpm release:prepare <version>` creates the release branch and updates the root and React manifests. CI passes this version to the Go build and compares the executable with the image label.

## Release Testing

Test organization, classification, criticality, and execution procedures are defined in [TESTING.md](TESTING.md).

The scope of mandatory release verification depends on the type of release and the nature of the included changes.

The scope of changes is determined relative to the preceding applicable public release and includes all changes contained in the new version.

### PATCH Release Verification

Complete the following checks before publishing a PATCH release.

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

Complete all PATCH checks and the following additional checks before publishing a MINOR release.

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

Use the [criticality criteria](TESTING.md#criticality) and the [operational scenarios](TESTING.md#installation-upgrades-and-recovery) for every version pair declared compatible in the release metadata.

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

Reuse verification results only when they apply to all of the following.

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

Each release must include machine-readable information covering the following.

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

For the Go preview, the supported starting point is a clean installation. The development installer can verify the current state and apply compatible forward changes. No released source versions, automatic rollback or cross-version downgrade paths are defined for this preview. See [migration checks](architecture/GO_CLI.md), [metadata publication](architecture/GO_METADATA.md#physical-storage-and-publication) and [recovery](OPERATIONS.md#backup-and-recovery).

If a feature changes schema or metadata in a way that prevents a data-preserving rollback, document the forward transition and decide the rollback policy during feature design. Publish supported paths with the release notes and verify each declared transition, including skipped versions, against the [operational scenarios](TESTING.md#installation-upgrades-and-recovery).

## Building Release Artifacts

Release artifacts must be built from the exact source revision intended for publication.

A public release must include the following artifacts and information.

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

The [preview build](#go-backend-preview) produces a binary and an image archive for a single platform. The product release requirements above still apply to distribution of an installable release.

## Publication

### Git Tags

Git tags for public releases use the `v` prefix.

For example, the tags for `0.2.0`, `0.2.1` and `1.0.0` are `v0.2.0`, `v0.2.1` and `v1.0.0`.

The tag must point to the exact verified source revision.

Pre-release builds may use tags with the corresponding suffix, such as `v0.3.0-rc.1`.

Published version tags must not be moved, reused, or replaced.

### Docker Tags

Each published image receives a tag corresponding to the exact product version.

The release channel tags track the newest versions in their respective channels.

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

Use repository-relative links in CHANGELOG.md for installation and recovery guides. The [publisher](../scripts/ci/publish-release.mjs) points those links at the release tag so readers see instructions for the version they downloaded.

Automatically generated lists of pull requests and contributors may supplement the release notes but must not replace a meaningful description of changes.

### Publication Integrity

Publication may proceed only after all mandatory checks have passed and the consistency of all release materials has been verified.

Release tools must support safe recovery from partially completed or interrupted publication.

A release must not be presented as fully available for installation until all required artifacts and metadata have been published.

If publication fails, incomplete operations may be retried using the same source revision and verified artifacts.

A published version is immutable. Corrections to its source code, installation materials, or other versioned artifacts require a new release.

Previously published version contents must not be silently replaced.

## Integration Branch Lifecycle

The `develop` branch is used for integration testing and is not a mandatory intermediate stage for accepting changes into `main`.

During active development, `develop` may be synchronized with `main` through regular pull requests and merge commits.

### After PATCH Releases

The existing history and contents of `develop` are retained.

The branch is synchronized with the current `main` branch while preserving ongoing and experimental development.

### After MINOR and MAJOR Releases

Publication of a MINOR or MAJOR release without a pre-release suffix begins a new integration testing cycle.

The `develop` branch is rebuilt from the exact released revision.

Maintainers rebuild the integration branch in the following order.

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
