# Contributing to MP CRM

## General Guidelines

MP CRM welcomes contributions from developers, users, and anyone interested in the project.

Contributions may include bug fixes, new features, performance improvements, testing, documentation, localization, and proposals for product improvements.

All contributors must follow the project's requirements, architectural conventions, and development processes, regardless of the tools or methods they use.

Decisions regarding product direction, significant architectural changes, and acceptance of contributions are made by the project owner and authorized maintainers.

## Communication and Collaboration

The project uses the following GitHub features:

- Discussions — questions, general discussions, sharing experience, and exploring ideas.
- Issues — public bug reports, feature requests and collaboration on public changes.
- Pull Requests — reviewing and accepting changes to the project.

Use Russian for tasks, specifications, discussions, pull request titles and descriptions, and review comments. Keep the [glossary](GLOSSARY.md), [architecture decisions](docs/adr/) and [agent instructions](AGENTS.md) in Russian too. Keep [commit messages](#commits) and [source code](docs/DEVELOPMENT.md#comments-and-code-documentation) in English. Preserve technical identifiers and quote diagnostics in their original form.

Maintainers plan development in a [private task list in MP CRM](docs/agents/issue-tracker.md). Contributors can work entirely through GitHub. Keep public issues and PRs understandable without access to private tasks. Link to public work from the tracker and keep private identifiers, URLs and notes out of the repository and GitHub.

Contributors are expected to communicate respectfully and constructively, keeping proposals and feedback focused on their technical or practical merits.

## Reporting Bugs

Before opening an issue, check whether the problem has already been reported.

Bug reports should provide enough information to reproduce and investigate the problem:

- Application version.
- Relevant environment details.
- Conditions and steps to reproduce the issue.
- Expected and actual behavior.
- Logs, screenshots, or other supporting materials where useful.

Do not include secrets, credentials, confidential information, or actual user data in public reports.

Security vulnerabilities must be reported according to the policy described in [SECURITY.md](SECURITY.md), rather than through public issues.

## Proposing Changes

Proposals should describe the problem being addressed, the expected behavior, and the practical benefits for users.

Significant changes to functionality, user-facing behavior, or architecture must be discussed and agreed upon with the project owner or authorized maintainers before implementation begins.

Do not begin implementing significant changes until their goals and scope have been agreed upon.

Significant changes require a corresponding task in the development tracker or a public GitHub issue. Reuse an existing report when it describes the work. Minor fixes that do not require prior discussion may be submitted directly through a pull request.

Before starting substantial work, claim the task in its tracker. For a public issue, leave a comment indicating your intention to work on it to avoid duplicating effort.

## Getting Started

Before starting development, consult the applicable project documentation:

- [DEVELOPMENT.md](docs/DEVELOPMENT.md) — development environment, tools, and engineering conventions.
- [REQUIREMENTS.md](docs/REQUIREMENTS.md) — product requirements.
- [ARCHITECTURE.md](docs/ARCHITECTURE.md) — architectural principles and documentation of individual mechanisms.
- [TESTING.md](docs/TESTING.md) — testing and verification requirements.

Contributors without permission to create branches in the main repository should work from their own forks.

## Branching Model

### Primary Branches

The project maintains two primary branches:

- `main` — the stable product branch containing accepted and verified changes.
- `develop` — the integration branch used to test features under development and experimental changes together.

The `main` branch maintains a continuous history and serves as the foundation for further development and release preparation.

The `develop` branch serves as an integration sandbox. It may contain unfinished, experimental, or otherwise unaccepted features. Its contents do not determine the scope of the next release.

Direct commits and pushes to `main` and `develop` are prohibited. Changes to these branches are accepted through pull requests, except during the defined procedure for rebuilding `develop`.

### Working Branches

Choose one immediate parent for each working branch. Start independent work from the current `main`. For related work, branch from the working branch that will receive the result. A child may have children of its own. Make the parent clear when coordinating the work and use it as the base for any pull request that returns the changes.

Before branching, check which unmerged changes the new branch will inherit and whether they belong in its eventual submission. Keep each branch focused on one task or an agreed set of changes. Develop features and fixes in working branches.

Use [focused local checks](docs/TESTING.md#local-development-checks) during development. A working branch can be pushed without opening a pull request or starting CI. If the branch already has an open pull request into `main` or `develop`, updating its head triggers [pull request validation](docs/TESTING.md#pull-request-checks).

### Combining Related Working Branches

For a large feature or development stage, start a combined working branch from `main`. Integrate each part into its immediate parent with a merge commit. Merges between working branches can be done locally. Repeat one level at a time until the combined branch contains the agreed changes.

In this example, the backend and frontend share a parent. Queries and API work both start from the backend.

```text
main
└── refactor/full-rewrite
    ├── refactor/go-backend
    │   ├── feature/queries
    │   └── feature/api
    └── refactor/react-frontend
```

Merge the queries and API branches into the backend. Merge the backend and frontend separately into the rewrite. When the frontend needs a backend change, integrate it into the rewrite first, then update the frontend from the rewrite. A direct backend merge into the frontend would also bring unfinished backend work into future frontend branches. If only a shared contract is ready, develop it in a separate child of the rewrite so both sides can receive it independently.

Before merging, fetch the current branch tips and inspect the incoming commits and changes. For example, `git log --oneline origin/refactor/full-rewrite..origin/refactor/go-backend` lists the commits the backend would contribute. Skip the merge if the target already contains them. Resolve conflicts and run the [focused checks](docs/TESTING.md#preflight-before-a-pull-request) on the combined result.

Before opening the final pull request into `main`, fetch the current `main` and check for commits missing from the combined branch. With the combined branch checked out, `git rev-list --count HEAD..origin/main` gives that count. Merge `main` only when the count is nonzero and resolve conflicts in the combined branch. Verify the final result and follow the usual [review and acceptance](#review-and-acceptance) process.

### Parallel implementation of a specification

An explicit request to run `implement-spec` authorizes a combined working branch, one child branch and isolated worktree per ticket, integration into the combined branch and publication of the working branches. Start with unblocked tickets. Keep the original checkout and unrelated worktrees intact. Bring each child up to date with its parent before integration. Verify the combined result before starting dependent work.

After the first integration and [local preflight](docs/TESTING.md#preflight-before-a-pull-request), open a draft PR from the combined branch to `main`. Keep it in draft while implementing the remaining tickets. Repeat the [branch update check](#combining-related-working-branches) before marking it ready. Review the complete change against the specification and project conventions, resolve findings, verify the result and update the PR. Remove only temporary worktrees created for this run after checking that their work is preserved.

This workflow authorizes marking the PR ready for review. [Acceptance and merging](#review-and-acceptance) remain separate decisions. A request for a commit, push or single ticket does not authorize opening a PR or creating additional worktrees.

### Allowed Merge Directions

| Source | Target | Purpose |
| --- | --- | --- |
| Working branch | Its immediate working parent | Integrate a completed part of the work. |
| Working branch created from `main` | `main` | Submit the complete change for acceptance by pull request. |
| Parent, including `main` | Its immediate working child | Bring the child up to date with its parent. |
| Working branch | `develop` | Test changes together by pull request. |
| `main` | `develop` | Synchronize the integration branch with the stable branch. |

Do not merge directly between siblings, across unrelated branches or past an intermediate parent. To share work, integrate it up to the nearest common parent and update the dependent branches from there, one level at a time. If the common parent is `main`, the shared change must pass normal acceptance first.

Merging `develop` into `main` or any working branch is prohibited.

Do not bring experimental changes from `develop` into working branches to resolve conflicts or make them compatible with the integration branch.

Temporary integration branches based on `develop` may be used to resolve conflicts that arise specifically from integrating multiple working branches. These branches are intended solely for integration testing and must never be used as a source of changes for `main`.

If a change depends on another feature that has not yet been accepted, explicitly identify the dependency and account for it when preparing the pull request.

### Integration and Feature Acceptance

Integration testing in `develop` is optional and does not change a branch's parent. Keep the working branch until its changes are accepted into `main` or the work is abandoned. Make further changes in the working branch and submit additional pull requests to `develop` as needed.

Final acceptance requires a pull request from a direct child of `main`. For a [combined working branch](#combining-related-working-branches), one pull request covers the whole agreed set of changes.

Before changes are accepted into `main`, their correctness and compatibility with the current stable branch must be verified independently of any testing performed in `develop`.

Successful integration testing in `develop` does not replace verification of changes being accepted into `main`.

Cherry-picking individual commits from `develop` is not the standard procedure for accepting features.

Integration into `develop` alone is not sufficient grounds for closing the corresponding issue as completed.

### The Develop Branch Lifecycle

During active development, `develop` is periodically synchronized with the current `main` branch.

After PATCH releases, the existing integration branch is retained and synchronized with `main`.

After MINOR and MAJOR releases, `develop` is rebuilt from the released stable version. Relevant unfinished working branches are reintegrated as needed.

Before rebuilding `develop`, ensure that all unfinished changes intended for further development have been preserved.

Rebuilding `develop` is a controlled maintainer operation and is not part of the regular development workflow. The procedure is defined in [RELEASING.md](docs/RELEASING.md).

### Branch Naming

Working branch names should reflect the purpose of their changes.

Combined working branches use the regular naming conventions. The `integration/` prefix is reserved for temporary integration branches targeting `develop`.

Recommended prefixes:

- `feature/` — new functionality.
- `fix/` — bug fixes.
- `refactor/` — refactoring.
- `docs/` — documentation.
- `test/` — testing.
- `perf/` — performance improvements.
- `chore/` — maintenance and infrastructure changes.

Include the public GitHub issue number in the branch name when one exists. Otherwise use a short descriptive name.

Examples:

- `feature/123-task-editor`
- `fix/456-record-save`
- `docs/architecture`
- `refactor/metadata-publication`

### Git History

Preserve changes made by other contributors. Do not rewrite another contributor's history or discard changes unrelated to your work.

Rewriting history is permitted only on your own working branch, provided that other contributors' changes are preserved and no existing integrations depend on the history being rewritten. Use `git push --force-with-lease` when a force push is necessary.

Once a working branch has been merged into `develop` or its parent, preserve the history of its integrated commits. Make subsequent changes through new commits.

Rewriting history, force-pushing, and deleting the `main` branch are prohibited.

Rewriting history, force-pushing, and deleting the `develop` branch are prohibited during regular development and are permitted only as part of the defined rebuilding procedure.

Keep your working branch compatible with the current `main` branch.

## Commits

Regular commit messages must be written in English and follow the [Conventional Commits](https://www.conventionalcommits.org/) specification.

General format:

`type(scope): description`

The `scope` is optional and should be included when it helps identify the affected area of the project.

Examples:

- `feat(tasks): support recurring tasks`
- `fix(records): preserve field values`
- `refactor(metadata): simplify publication lifecycle`
- `docs(architecture): describe relation contracts`
- `test(acl): cover record ownership restrictions`

Commits should contain logically related changes. Each commit message must accurately describe its contents.

Standard Git commit messages are permitted for merge commits.

Breaking changes to existing public contracts must be marked according to Conventional Commits. The rules governing their impact on version numbers are defined in [RELEASING.md](docs/RELEASING.md).

## Change Requirements

Changes must comply with agreed product requirements, architectural constraints, and engineering conventions.

Do not include unrelated fixes, unplanned refactoring, or functionality outside the agreed scope.

When changing existing behavior, architectural mechanisms, contracts, or conventions, update the corresponding documentation.

Verify changed behavior and directly affected mechanisms according to [TESTING.md](docs/TESTING.md). Add or update tests as necessary.

Do not weaken existing checks or architectural constraints merely to make changes pass verification.

Do not include temporary files, local configuration, diagnostic artifacts, secrets, or materials not intended for publication.

## Pull Requests

A pull request should represent a coherent, complete set of related changes.

Run the [local preflight](docs/TESTING.md#preflight-before-a-pull-request) before opening a pull request and report the checks you ran and their results in the description. Draft pull requests are welcome for work in progress. Hosted CI runs the applicable suites for pull requests into `main` and `develop`, including drafts.

For pull requests into a primary branch, use `develop` for integration testing and `main` for final acceptance.

Use the [project language](#communication-and-collaboration) for the description in a Conventional Commits title. Keep the type and optional scope in English, for example `feat(tasks): добавить фильтр по исполнителю`.

Pull request descriptions must include:

- The purpose of the changes and the problem being addressed.
- A brief summary of significant changes.
- References to related public issues, where applicable.
- Checks performed and their results.
- Dependencies on other changes under development, where applicable.
- Breaking changes, migrations, limitations, and upgrade considerations, where applicable.

For user interface changes, include screenshots or other materials demonstrating the result when useful.

Before requesting review, check the contents of the pull request, ensure that it contains no unrelated changes, update the relevant documentation, and complete the necessary checks.

## Review and Acceptance

Pull requests submitted by regular contributors require at least one independent approval from an authorized reviewer.

Reviews assess compliance with product requirements, architecture, and engineering conventions, as well as implementation correctness, adequacy of verification, and documentation accuracy.

Pull request authors must address reviewer feedback by making the necessary changes or providing a reasoned explanation for disagreeing with a suggestion.

Significant changes made after approval require another review of the affected changes.

Pull requests may be accepted only after all required automated CI checks have passed and blocking review comments have been resolved.

Required checks are determined by the target branch, the nature of the changes, and the procedures defined in [TESTING.md](docs/TESTING.md).

Only the project owner and appointed maintainers have the authority to accept and merge pull requests.

### Sole Maintainer Exception

While the project owner is the sole maintainer, they may merge their own pull requests without independent approval.

This exception applies only to the independent review requirement. It does not waive the requirement to use pull requests, pass automated checks, or comply with other established restrictions.

Self-review does not constitute independent approval.

This exception no longer applies once other authorized reviewers are available.

### Merge Methods

Merges of working branches into `develop` and `main`, as well as synchronization of `develop` with `main`, must use merge commits that preserve the original commit history.

Squash merges and rebase merges are not used when integrating changes into the primary branches.

If necessary, clean up the history of a working branch before its first integration, following the established Git history rules.

Keep a parent branch while active children still need to merge into it. A working branch may be deleted after its changes have been accepted into `main`, or after a decision has been made to abandon the corresponding work, provided that its contents are no longer needed.

Release preparation and publication procedures are defined in [RELEASING.md](docs/RELEASING.md).

## Changelog

Significant product changes are documented in [CHANGELOG.md](CHANGELOG.md), following the [Keep a Changelog](https://keepachangelog.com/) approach.

When making significant changes, contributors must add a brief description to the appropriate category under `Unreleased`:

- `Added` — new functionality.
- `Changed` — changes to existing functionality.
- `Deprecated` — functionality intended for future removal.
- `Removed` — removed functionality.
- `Fixed` — bug fixes.
- `Security` — security changes whose details may be publicly disclosed.

Entries should describe changes that matter to users, developers, integrators, and system administrators, rather than listing technical operations or modifications to individual files.

A pull request may contain no changelog entries, a single entry, or multiple entries, depending on the nature of its changes.

Internal changes that do not affect functionality, public contracts, operations, or other significant properties of the system do not require a separate changelog entry.

When changes are accepted into `main`, changelog entries must reflect the functionality actually being accepted. Do not include changes that exist exclusively in `develop` in the stable product's changelog.

During release preparation, the maintainer reviews changelog entries for completeness and accuracy, removes duplicates, and creates the section for the corresponding version.

Automatically generated GitHub Release Notes may be used to provide additional information about accepted pull requests and contributors.

## Use of AI Tools

The use of artificial intelligence tools in development is permitted.

Disclosure of AI usage is not required.

Contributors are responsible for the contents, correctness, maintainability, and lawful use of their submitted changes, regardless of how those changes were produced.

AI-generated changes are subject to the same requirements, verification, and review procedures as all other contributions.

## Contribution Licensing

By submitting changes to the project, contributors confirm that they have the necessary rights to distribute those changes under the project's license.

Do not introduce third-party code, materials, or dependencies whose terms are incompatible with the project's license.

Contributions are accepted under the terms of the license specified in [LICENSE](LICENSE).

A separate Contributor License Agreement (CLA) and mandatory Developer Certificate of Origin (DCO) sign-off are not required.
