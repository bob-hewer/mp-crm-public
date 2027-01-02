# Testing MP CRM

Start with [local development checks](#local-development-checks) for the change in progress. Use the [preflight](#preflight-before-a-pull-request) when preparing a pull request. The sections below also describe how to reproduce individual CI jobs and verify releases.

## Go backend checks

The [pull request workflow](../.github/workflows/pull-request.yml) selects six Go test groups with the race detector through the shared planner. A separate [backend preview](../.github/workflows/go-backend.yml) packages the [production build](RELEASING.md#go-backend-preview) for pull requests that touch its inputs.

| Job | Coverage |
| --- | --- |
| `core` | Formatting, module graph, `go vet`, browser OpenAPI generation and every package outside the two groups below. Includes Redis sessions, module boundaries and local storage protocol tests with `rclone`. |
| `application` | CLI processes with `-services`, explicit migrations, failed migration recovery, maintenance across restarts, application startup and shutdown, both HTTP APIs and authenticated session recovery. Process tests share installation keys for the lifetime of their database. The application uses another database. The runner executes system transfer tests separately from the rest of the application package in the same job. Each invocation keeps the 15-minute timeout and race detector. |
| `postgres` | Four runners split the sorted list of top-level tests in `internal/postgres` by position. Subtests stay together. Each runner compares its selected and executed test names. |
| `preview` | The compiled image waits for an explicit CLI migration. The probe creates the first administrator, a record and a draft via the browser API. It checks PostgreSQL connections, command rejection and persistence of maintenance across container replacement. Cache clearing must preserve the draft and login. The test checks the session, metadata revision, key files, storage health and job counters. The [packaged backup CLI](OPERATIONS.md#backup-and-recovery) must restore the catalog, record and draft in isolation without working metadata files, revoke earlier sessions on resume and exclude storage contents. Run `python3 -I deploy/tests/go_backup.py` for P0 coverage of legacy and current backup layouts, catalog revision mismatches, marker selection and nested mounts. |

To reproduce a Go job, run the relevant group from the repository root on Linux as a regular user with Go from [go.mod](../mp-backend/go.mod), a C compiler, Docker, OpenSSL and `rclone`. Each invocation starts its own authenticated PostgreSQL and Redis containers with random loopback ports and removes them on exit. This isolates database-wide session notifications. The scripts reject unexpected skipped tests. The external S3 bucket check and four performance measurements remain opt-in.

```bash
bash scripts/ci/test-go.sh core
bash scripts/ci/test-go.sh application
for shard in 1 2 3 4; do bash scripts/ci/test-go.sh postgres "$shard" 4 || exit 1; done
```

For the development installer and proxy, use the [fresh installation check](../mp-backend/README.md#clean-installation). It checks that installation invokes the migration once, skips it on restart and respects an operator pause. The preview uses the same [HTTP checks](../scripts/dev/go_install_probe.py) directly against Go and needs no frontend.

The P0 [production recovery check](../scripts/ci/test-go-production.sh) exercises the original backup format, then the separate secrets directory after an interrupted address change. Check the source pause, rejected keys, archive contents, recovered file permissions, CLI status and service probes. A fresh sign-in through the restored container’s loopback API verifies the accepted settings revision, masked Google and Yandex credentials and the workflow origin list. For a focused run use `python3 -B -m unittest deploy.tests.go_backup`, plus `TestMaintenanceSettingsSnapshotRequiresPause` and `TestSettingsSnapshotPreservesAcceptedInputsWithoutInterruptedRestart` in the Go application and configuration packages.

### International phone validation

After `pnpm install --frozen-lockfile` in `mp-frontend/`, run `node scripts/dev/phone-plans.mjs --check` from the repository root. This verifies the [generated plans](architecture/FIELD_VALUES_GO.md#international-phone-numbers) and compares the Go validator with the editor's `react-phone-number-input` import at every calling code and input length, including shared plans and dialing prefixes. When updating either phone package, review changes to parsing and metadata, then run `node scripts/dev/phone-plans.mjs --write` to regenerate and compare. Commit the generated file with the dependency change. The preview job checks the pinned package versions without installing frontend dependencies.

The regular `core` suite covers normalization, possible lengths and error locations for single and multiple fields. The `application` suite exercises draft validation, editing and saving, plus browser and integration updates.

### Focused checks

For [field help](architecture/CLIENT_RUNTIME.md#field-actions), run the P0 browser scenarios for the field type trial in `builder-fields.spec.ts` and for separate explanation panels in `auth.spec.ts`. Exercise touch, wheel and keyboard scrolling, Escape, focus retention and the return of help after correction. Check publication with `TestFieldDescriptionPublication` and transfer of both enabled and disabled descriptions with `TestConfigurationTransferThroughBrowser` on disposable PostgreSQL and Redis.

For rejected operations, P0 cases cover approval limits and simultaneous input failures (`TestApprovalAnswerReportsCommentLimitAndIndependentInputs` and `TestBrowserRunsPagedImportAndExportWithCurrentRecordAccess`), integration captions (`TestWorkflowErrorOmitsBrowserCaptionsForIntegrations`) and retained import positions (`TestImportPositionSurvivesDiscardingTheSource` and `TestImportReportFallsBackToPositionWhenAccessIsLost`). The P0 Chromium scenarios cover correction of independent inputs in `workspace-builder-board.spec.ts`, webhook URL errors and delivery attempts in `workspace-integrations.spec.ts`, background imports and export headings in `workspace-views.spec.ts`. P1 `Exchange.test.tsx` covers a replay without a stored worksheet position and rejection of a new field name.

For [diagnostic events](architecture/RECORDS.md#diagnostic-events), run the P0 Go cases `TestWorkflowDiagnosticAddressesEachRejectedCell`, `TestWorkflowDiagnosticCountsOmittedRows`, `TestRejectedCollectionAndCompoundMembersKeepIndependentAddresses`, `TestDiagnosticSurvivesLogFailure` and `TestAdministratorAppliesOnlyValidatedOAuthChanges`. Include `TestCompositeUniqueConcurrentCreates` on disposable PostgreSQL. The P0 Chromium scenarios in [workflows](../mp-frontend/e2e/workspace-workflows.spec.ts) and [views](../mp-frontend/e2e/workspace-views.spec.ts) cover multiple invalid cells, removal, retained inline drafts and copying a localized import report after reload without reading the source. P1 client tests in `workflow-feedback.test.ts` and `Operations.test.tsx` check grouping, parameters, history isolation and redaction.

For [ZIP migration](architecture/GO_LEGACY_IMPORT.md#whole-system-migration), use disposable storage as described in the [backend guide](../mp-backend/README.md#verification). Run `go test -race -count=1 -run 'Legacy|Transfer|RestoreArchive|Restored|PrepareTaskCollaboration|EditorLayout|OrdinaryFormula|PresentationRelationTotals' ./internal/core/transfer ./internal/api/web ./internal/postgres` in `mp-backend/`. Use synthetic archives to check preview rollback, replay after restart, administrator identity, record and attachment binding, permission changes, repeated placements and layout publication. Run the entire `./internal/core/transfer` package when changing formula conversion. Keep installation exports out of fixtures and browser traces.

Use `Backup.test.tsx`, `workspace-backup.spec.ts` and `workspace-builder-board.spec.ts` to check ZIP import from the common picker and the older archive link, including a failed revision read after a successful write, distinct warnings for filters and styling, keyboard access to bounded examples, counts across preview and apply, and a refresh of language and workspace preferences after full restoration. Check imported card documents against `schema.test.ts` and `CardLayout.test.tsx`. Cover a title-only card, repeated legacy titles in shared rows, a hidden title, and the dependency list after republication. The scenarios in `workspace.spec.ts` use synthetic browser API and live responses to exercise repeated fields, table columns, restricted links, cell edits, sorted membership pages, search, related paths, totals, files, related draft creation and versioned writes. Use `Builder.test.tsx` to check formula source editing. With a disposable installation and synthetic ZIP, verify the historical title after reload, edit an input in a related table and check the new title and total after another reload.

The P0 `TestRelatedCreationCeiling` checks global target restrictions, old names, retained selection and API v1. Run the P0 `TestConfigurationTransferThroughBrowser` for legacy creation flags and canonical export.

For [object types](architecture/GO_METADATA.md#object-types), run the P0 Go tests `TestObjectType*`, `TestCatalogObjectType`, `TestCatalogCategoryCollision` and `TestSystemObjectViewScope` in metadata, its instance package and PostgreSQL. Check factory identity, invalid imports, catalog collisions, archived values after restart, saved filter dependencies and contact links. Run the P0 Chromium scenario in [workspace-builder-board.spec.ts](../mp-frontend/e2e/workspace-builder-board.spec.ts) for type autosave and reload and the P1 translated object creation test in `Builder.test.tsx` for task and calendar independence.

For [PostgreSQL metadata](architecture/GO_METADATA.md#postgresql-catalog-and-upgrade), use isolated PostgreSQL and Redis instances for the P0 checks in `internal/app`. Run `TestCatalogDatabaseRestart`, `TestUpgradeAcceptedCatalogIsAtomic`, `TestMigrationResumesAfterCommitAndCleansVerifiedSources`, `TestCatalogRejectsDamagedBindings` and `TestUpgradeFactoryProtectionPreservesAllowedChanges` for durable edits, invalid inputs, retry, binding integrity and factory protection. `TestPublishedCatalogCache` covers concurrent startup, corruption and cache clearing.

For expression depth, run P0 `TestCatalogExpressionHopLimit` in `internal/core/metadata` to check the installation boundary, indexed paths, the one-collection invariant and the full member condition of a Rollup.

For legacy polymorphic creation settings, run P0 `TestCreationUpgradeReportsOnlyAcceptedChangesOnce` in `internal/core/metadata/instance` and `TestNativeRetiredCreationExceptions` in `internal/core/transfer`. Check the P1 Chromium scenario `reviews linked configuration` in both locales for the affected fields and types and a second preview without changes.

For [conditional creation and deletion](architecture/GO_METADATA.md#manual-creation), run the P0 PostgreSQL cases `TestRelationCreationCondition`, `TestRelatedCreationBetweenPeers`, `TestDeleteConditionCascade` and `TestDeleteConditionCost` against isolated services. Cover both creation polarities, linking independently created items, selecting existing records, preview, shared parents, atomic rollback and query counts for 1, 10 and 100 children. Check the two editors in the P0 Chromium scenarios in `builder-fields.spec.ts`. P1 component cases in `RecordRelation.test.tsx` and `Builder.test.tsx` cover accepted draft state and removing a saved condition.

For [manual creation](architecture/GO_METADATA.md#manual-creation), run the P0 catalog and transition checks in `TestManualCreationCatalog` and `TestExistingObjectSettingsChangeWithoutRewritingValues`. Check table and column commands in `workspace-builder-board.spec.ts`, related creation in `workspace.spec.ts` and publication, reload and API creation in the isolated Estimate board scenario. Run the P1 switch and calendar checks in `Builder.test.tsx` and `calendar-model.test.ts`.

For [workspace search](architecture/CLIENT_RUNTIME.md#search-favorites-and-notifications), run the P0 client tests in `WorkspaceSearch.test.tsx` and `RecordList.test.tsx`. The P0 Chromium scenarios in [workspace-search.spec.ts](../mp-frontend/e2e/workspace-search.spec.ts) cover the expanded and compact sidebar, keyboard selection on narrow screens, independent local queries on CRM and administration tabs, exact tag lookup, draft protection, task cards opened from another object, stale suggestions and links after losing access and a return to the filtered table at its previous position. Check redistribution between records, tasks and settings, Enter before the first response and late responses in the client tests. The P0 full results scenario jumps past 200 matches, checks the object filter and badge, opens a card and restores the selected row. For both text and tags, verify one snapshot request and stable tab counts across filtering, paging, tab switches and a return from a card. Distinguish an empty tab from a failed snapshot. Check manual retry, a fresh submission of the same text and removal of a revoked task without a second search. Repeat the same tag lookup 20 times with 250 matches each. Verify that only the latest snapshot remains and Back cannot reopen a superseded result. Run `RecordTable.test.tsx` and the long table scenario in `workspace-views.spec.ts` for changes to shared page boundaries or scroll restoration. The [isolated installation](../mp-frontend/e2e/auth-live.spec.ts) also finds the persisted record through the browser API, opens it by keyboard and returns to the list. Check the settings group in both suggestions and all results, including delegated tabs, a revoked link, personal and CRM time zones, nested appearance controls, the object archive, subscriptions, unsaved forms and a failed record lookup. With disposable PostgreSQL and Redis, run the P0 tests in `internal/postgres` for counts across object boundaries (`TestRootRecordLimits`), hidden titles (`TestRecordScopesPairFieldsWithTheirRows`) and changes to private list membership (`TestPrivateTaskListMembership` and `TestPrivateTaskListAppliesBeyondWorkspace`) and `TestRecordGraphThroughBrowserAndPublicAPI/task_title_search` in `internal/app` for mixed task and CRM results on the browser route and compatibility with v1. The [view scenarios](../mp-frontend/e2e/workspace-views.spec.ts) also check table totals, row selection and reload after searching.

For failure reports, run the P0 PostgreSQL test `TestWorksheetFailureRetainsHeaderAfterDiscardingInput` and the P0 client cases in `Operations.test.tsx`, `Exchange.test.tsx` and `Integrations.test.tsx` for authorized job and delivery snapshots, deduplication, locale changes and copied worksheet positions. Run the P0 access test `TestImportReportFallsBackToPositionWhenAccessIsLost` in `internal/api/web` and the P1 unit tests `TestRowFailureReportsOmittedIssues` and `TestDeliveryRetainsDistinctFailureIDs` in `internal/core/jobs` and `internal/core/integrations`. Verify deduplication and clipboard privacy with the P0 browser component scenario in `Operations.test.tsx`.

For [full search snapshots](architecture/QUERY_API_GO.md#browser-result-pages), run the P0 tests `TestBrowserSearchSnapshot` in `internal/api/web` and `TestSearchSnapshotRejectsOversizeBeforeSpooling` in `internal/api/recordhttp`. Check both totals, temporary file cleanup and rejection of partial or oversized responses. Verify the browser schema with `TestWebContract` in `tools/webopenapi`. With disposable PostgreSQL and Redis, run `TestGlobalSearchPagesByTitleThenContent` in `internal/postgres` for ordering and transaction consistency across batches, and `TestSearchFieldsThroughBrowserAndPublicAPI` in `internal/app` for phone matches and rejection of snapshot requests on v1.

For [tag results](architecture/CLIENT_RUNTIME.md#search-favorites-and-notifications), run the P0 PostgreSQL `TestTagSearch` with disposable services to check field grants, private tasks and counts after revocation. The P0 Chromium cases in `workspace-search.spec.ts` and `workspace.spec.ts` cover translated and renamed tags, phone-like names, paging beyond 200, returning to a filtered table and losing access to a task. The P0 [isolated installation](../mp-frontend/e2e/search-tags-live.ts) checks two CRM objects, two task lists, removing one of two tags, **Show all**, Back, reload and an untagged title containing both translations.

For task smart filters, run the P0 [PostgreSQL checks](../mp-backend/internal/postgres/task_filters_test.go) for catalog versions, tag keys after renaming, private lists, shared filters, page totals and loss of field access. Include `TestTaskWorkspaceScopesAndBoards`, `TestTaskWorkspaceUnassignedChecksFieldScopeBeforeCounting` and the `recordhttp` period tests for the factory predicates. The P0 [task browser test](../mp-frontend/e2e/workspace-tasks.spec.ts) checks a missing tag on reload. P1 scenarios in the same file cover creation from each section, independent toggles, color and name changes and the factory boards. The P1 [table test](../mp-frontend/e2e/workspace-views.spec.ts) checks repeated clicks and removal with a disjunction, manual conditions, favorites, search and sorting.

For [global search fields](architecture/GO_METADATA.md#global-search-fields), run the P0 [PostgreSQL tests](../mp-backend/internal/postgres/search_fields_test.go) and the `search_documents` and `search_contacts` subtests of [`TestSearchFieldsThroughBrowserAndPublicAPI`](../mp-backend/internal/app/search_integration_test.go) with disposable PostgreSQL and Redis. Cover phone titles, original digits, an automatic number with padding, multiple email addresses and URLs, hidden contact attributes, removing an entry and turning off search for a field. Check existing rows past 200, cross-object title priority, role and attribute revocation, selection changes, document updates, migration twice, restoration and transaction rollback. The P0 [disposable installation](../mp-frontend/e2e/auth-live.spec.ts) selects and clears a Task description after creating a task and checks highlights in both browser views. A second session loses the description match and its count after a role edit while retaining the title match. The [contact scenario](../mp-frontend/e2e/search-contacts-live.ts) checks a national number in a second contact after publishing and reopening object settings. P1 checks in `Builder.test.tsx` and `WorkspaceSearch.test.tsx` cover field selection, regional query input and rendering literal context.

For [task list sharing](architecture/GO_TASKS.md#visibility-and-assignments), run the P0 [membership tests](../mp-backend/internal/postgres/task_privacy_test.go) and the `integration_owned_private_list`, `shared_list_access_without_editor` and `private_task_comments` subtests of `TestRecordGraphThroughBrowserAndPublicAPI` with disposable PostgreSQL and Redis. Compare human and API owners, a member, an unrelated user and an administrator before invitation, during membership and after removal. Include board columns, related records, search, stale drafts, task totals and Trash counts. Run `TestPrivateTaskListOwnerUpgrade` to check existing invitations and task data. The P0 [task menu and sharing](../mp-frontend/e2e/workspace-tasks.spec.ts) and [stale search link](../mp-frontend/e2e/workspace-search.spec.ts) browser scenarios exercise the client with fixture responses.

For [task list settings](architecture/NAVIGATION.md#task-lists-and-folders), P0 [Chromium scenarios](../mp-frontend/e2e/workspace-tasks.spec.ts) check authorized controls and payloads, loss of field and relation permissions on retry, self-removal from another list and separate deletion confirmation. P1 cases check cancellation, reopening, recovery after a failed personal or list save, and board creation from the Boards tab. The [disposable installation](../mp-frontend/e2e/auth-live.spec.ts) saves color, sharing and booking together and reopens the list after reload. Run `Tasks.test.tsx`, `ColorIconField.test.tsx` and the membership tests above. The task header recovers a missing conflict snapshot without losing the concurrent rename. Task type editing resolves a concurrent name before saving workload and name together.

For [task recurrence](architecture/GO_TASKS.md#recurrence-and-reminders), the P1 PostgreSQL test `TestTaskRecurrenceChoices` checks readable and restricted browser choices for periods and weekdays. Run `TestTaskWeeklyRecurrenceProducesOneSuccessorAfterReplay` on disposable PostgreSQL and Redis to verify a single successor after replay with weekdays and a series end in the selected zone. The P1 schedule component and adapter tests cover milestone conversion, the default reminder, duplicate removal, daylight saving transitions and protected endpoints. The P0 PostgreSQL test `TestTaskDatedReminders` checks exact delivery and digest membership without an anchor. P0 PostgreSQL cases `TestTaskDigestFieldAccess`, `TestTaskDigestAfterDowntime` and `TestTaskDigestAfterSkippedDelivery` check independent field grants, expired dates and inaccessible tasks. Use the P1 PostgreSQL tests `TestTaskReminders*` for field access, delivery order, replay and cancellation, and `TestUpgradeTaskReminders` for the upgrade from single reminders.

For [row and field permissions](architecture/ACL.md#field-and-attribute-access), the P0 PostgreSQL cases `TestGroupSourceOncePerOrderAndClient`, `TestOrderProjectionHidesGroupValuesInSQL`, `TestOrderCollectionRolesMaskedBeforeProjection` and `TestOrderExpressionsRespectIndependentGrants` verify page boundaries, duplicate memberships, raw projections and hidden operands. With disposable PostgreSQL and Redis, run the P0 server case `TestGroupPolicyThroughBrowserAndAPI` for a direct grant plus two inherited assignments and their successive revocation.

For row [capabilities](architecture/TABLES.md), run the P0 client cases in `page-rights.test.tsx` and `Tasks.test.tsx`. Compare IDs sent for overlapping windows, changed versions, board ACLs, account switches, schema changes and Trash. The P0 Chromium cases in `workspace-tasks.spec.ts` count requests across list, menu, editor, save and dependency changes, and check a single retry after a task type batch fails. The P0 cases in `workspace-card-leave.spec.ts` cover direct admin visits, reload and both exits from a deleted nested card. Run the minimal receipt cases in `workspace.spec.ts` and `workspace-views.spec.ts` with the access event arriving before and after the HTTP response.

For the [default task layout](architecture/LAYOUTS.md), the P0 [Chromium scenario](../mp-frontend/e2e/workspace-tasks.spec.ts) checks the order of all seven fields in the first frame showing Status and again after the values load. Verify that the CRM link appears first, the checklist precedes the description and selecting another board column updates the task.

For [task types](architecture/GO_TASKS.md#list-boards-and-backlog), run the P0 PostgreSQL checks `TestTaskTypeInUsePreservesTaskLinks`, `TestTaskChecksIncludeDependantsAndRestores`, `TestTaskOutcomeHint` and `TestTaskBoardCandidates`. Check stale deletion previews, the last reference, incompatible board changes and required results. P0 [Chromium scenarios](../mp-frontend/e2e/workspace-tasks.spec.ts) exercise separate list and type grants, legacy board access denial and retry after a temporary failure in both tabs, boardless types, CRM sources, cancellation and deletion with confirmation. The [disposable installation](../mp-frontend/e2e/task-types-live.ts) creates a type in a personal list, chooses it on the full task card and verifies the task’s placement after renaming the type. P1 checks in `Tasks.test.tsx` cover removal of the separate task settings command. `TestTaskTypeWorkloadChoices` checks the browser schema with and without access to workload choices.

For [task folders](architecture/NAVIGATION.md#task-lists-and-folders), P0 coverage includes `TestTaskFoldersFollowListAccess` for folder visibility, linked fields, inverse relations, history and revocation, and the [workspace API test](../mp-backend/internal/app/theme_integration_test.go) for isolated preference updates across devices. The P0 [Chromium scenarios](../mp-frontend/e2e/workspace-tasks.spec.ts) exercise separate creation grants, keyboard and pointer input, the first click on leaving an empty or edited row, concurrent renames and retry, shared folder sorting, moving lists without changing membership and independent owner and guest placement. The [CRM sidebar scenario](../mp-frontend/e2e/workspace-navigation.spec.ts) also exercises cross-section dragging in the same component. The [disposable installation](../mp-frontend/e2e/auth-live.spec.ts) checks two signed-in users, independent placement of an invited list after reload, shared folder renaming, mixed visibility, revocation of the last visible list and moving the last list out of its folder. The P1 [component checks](../mp-frontend/src/workspace/Tasks.test.tsx) cover optional fields and ordering within a folder.

P0 Chromium coverage in `workspace-tasks.spec.ts` saves a task from the general List action, returns to its personal or shared list, and verifies membership using the saved draft.

For the [task Inbox](architecture/GO_TASKS.md#browser-workspace), P0 PostgreSQL cases `TestTaskCRMTreeAccess`, `TestTaskWorkspaceScopesAndBoards`, `TestTaskPlanAtomicPreviewAndWorkspace` and `TestTaskWorkspaceUnassignedChecksFieldScopeBeforeCounting` cover imported and native CRM trees, ordinary references, visibility, read receipts and filters. Run `TestRecordGraphThroughBrowserAndPublicAPI/live_task_workspace` to compare the list and board totals after moving a task through API v1. The [isolated installation](../mp-frontend/e2e/auth-live.spec.ts) checks unassigned work, reassignment, a restricted list, live updates in two sessions and reload. P1 [Chromium](../mp-frontend/e2e/workspace-tasks.spec.ts) and [column](../mp-frontend/src/workspace/task-summary.test.ts) cases check quick entry in Inbox and My tasks.

For [task assignments](architecture/GO_TASKS.md#browser-workspace), the P0 PostgreSQL tests `TestTaskWorkspaceUnassignedChecksFieldScopeBeforeCounting` and `TestTaskPlanRechecksAssignmentOnDrop` check field access before paging and revoked assignment rights before saving. The P0 [assignee tab scenario](../mp-frontend/e2e/workspace-tasks.spec.ts) and [column tests](../mp-frontend/src/workspace/task-summary.test.ts) distinguish hidden assignments from empty ones. The P1 [task component tests](../mp-frontend/src/workspace/Tasks.test.tsx) check permanent tabs and scope preservation.

For [task dependencies](architecture/GO_TASKS.md#task-relationships), P0 Chromium checks in [workspace-tasks.spec.ts](../mp-frontend/e2e/workspace-tasks.spec.ts) cover a mixed delta from the row menu, hidden members, both directions on the card and the first click to reopen a predecessor after closing the card without a socket update. Run `Tasks.test.tsx` for stale editor projections and conflicting status commands.

For [task list sections](architecture/RECORD_VIEWS.md#task-list-sections), the P0 PostgreSQL case `TestTaskTreeSectionsAcrossPages` checks an off-page root, a private ancestor and filtered links. Run `TestTaskRoutesRequireExplicitTypedRequests` and `TestTaskQueryWebContract` for the browser query contract. P0 Chromium cases in [workspace-tasks.spec.ts](../mp-frontend/e2e/workspace-tasks.spec.ts) cover both themes, keyboard focus on the row menu, grouping across offsets and rejected completion. The [disposable installation](../mp-frontend/e2e/auth-live.spec.ts) compares a three-level branch in hierarchical and flat modes with status grouping, then checks completion, reopening and reload. P1 [component tests](../mp-frontend/src/workspace/Tasks.test.tsx) cover independent disclosure, cancelled rows, hidden links and child-first paging.

For [task completion](architecture/GO_TASKS.md#preview-and-commit), the P0 [PostgreSQL tests](../mp-backend/internal/postgres/task_completion_test.go) and [browser API integration](../mp-backend/internal/app/task_integration_test.go) exercise hidden blockers, starting and completing after predecessor completion or cancellation, column transitions and a reopened child between preview and commit. The P0 [manual board test](../mp-backend/internal/postgres/board_order_test.go) checks atomic result and placement, lost access, invalid neighbors and replay. The P0 [Chromium scenarios](../mp-frontend/e2e/workspace-tasks.spec.ts) cover collapsed tasks, filtered blockers, card and board transitions, dismissing a required result, refusal and retry. Check the pending title, checkbox and column before releasing the response. The [isolated live check](../mp-frontend/e2e/auth-live.spec.ts) completes a child and its parent and checks the list, board and card after reload. P1 [component tests](../mp-frontend/src/workspace/Tasks.test.tsx) cover a single Save for task fields, one-click menu transitions, required results, duplicate commands and permission changes. Check automatic preview and commit on list and [Gantt drops](../mp-frontend/e2e/workspace-calendar-gantt.spec.ts), including a lost response and retry with the original key.

For [pipeline transitions that close a CRM task](architecture/GO_TASKS.md#synchronizing-a-crm-record-and-its-root-task), run the P0 PostgreSQL test `TestTaskCRMRootPipelineSubtasks` to check completion, cancellation, rollback and retry. The P0 Chromium cases in `workspace.spec.ts` and `workspace-builder-board.spec.ts` check the refusal during preview and a child reopened before the write. The P1 cases in `PipelineStrip.test.tsx` distinguish open subtasks from list and date conflicts.

For [task branch moves](architecture/GO_TASKS.md#moving-a-branch-between-lists), run the P0 [PostgreSQL tests](../mp-backend/internal/postgres/task_move_test.go) for assignment and list access changes, required boards, CRM ownership, stale descendants and bookings. The P0 [branch editor and task drag scenarios](../mp-frontend/e2e/workspace-tasks.spec.ts) exercise cancellation, explicit detachment and retry after a conflict in Chromium. Hold the pointer through a list change, a tab change and board selection. Check loss of access and version changes before release. The assignee, Week and offscreen backlog scenarios verify one-field changes. P1 cases cover the choice offered on each ambiguous tab. The P1 [component tests](../mp-frontend/src/workspace/Tasks.test.tsx) cover paged descendants and ambiguous destination columns.

For weekly deadlines, P0 [PostgreSQL tests](../mp-backend/internal/postgres/task_plan_test.go) cover hidden fields, revoked updates and unchanged bookings. The P0 [week tab scenario](../mp-frontend/e2e/workspace-tasks.spec.ts) verifies the deadline-only payload, the backlog and a rejected move. P1 coverage checks [workspace preferences](../mp-backend/internal/app/theme_integration_test.go), [inheritance and reset](../mp-frontend/e2e/workspace-session.spec.ts), [calendar boundaries](../mp-frontend/e2e/workspace-calendar.spec.ts), [date selection](../mp-frontend/e2e/builder-fields.spec.ts) and [resource weeks](../mp-frontend/src/workspace/resource-hours.test.ts) across daylight saving changes.

For the [browser OpenAPI description](architecture/API.md), run `go test -count=1 ./tools/webopenapi` in `mp-backend/`. The contract checks cover the HTTP routes and the WebSocket subscription, stream ID, cancellation, focus, query change, HTTP snapshot and server frame schemas. When editing [live page examples](architecture/LIVE_UPDATES.md#live-pages), check them against the generated `x-websocket` schemas. Include an empty initial window, an unchanged order on a later page and a notification-only subscription.

P0 task queue checks in `TestTaskRecurrenceCreatesBeforeNextStart`, `TestTaskRecurrenceEarlyCompletion` and `TestTaskRecurrenceTimingSurvivesReminderEditsAndUpgrade` use disposable PostgreSQL to verify actual creation, the successor’s reminders and migration of previously queued repeats. Include `TestTaskAfterCompletionAndObsoleteJobs` and `TestTaskRecurrenceWithRequiredResource` for the completion-based option and resource allocation.

P0 live transport checks in `workspace-live-transport.spec.ts` count physical connections for a table, saved card and personal subscription, then verify navigation with WebSocket unavailable. `TestWorkspaceLiveTabsAndHTTPSnapshot` exercises three tabs on the same account, event delivery and HTTP snapshots against disposable PostgreSQL and Redis. Run the Go `TestLive` and `TestWatchSession` cases with the race detector for isolation, session invalidation, timer behavior and shutdown. `TestRecordHistoryCommitOrderAndSignals` covers ACL-only commits.

For [live pages](architecture/LIVE_UPDATES.md#live-pages), the `core` group checks frame validation, row replacement, column additions and coalescing of viewport changes. The PostgreSQL groups cover visibility rules, linked values, cursor binding, time-dependent filters and skipped reads for unrelated commits. The `application` group exercises column reveal after a concurrent edit, replacement and renaming of a link and edits to a linked member with an unchanged label through real loopback sockets. To isolate the cost of field grants and page sizing, run `go test -run '^$' -bench '^(BenchmarkPageReadAccess|BenchmarkLinkedPageBudget)$' -benchmem ./internal/postgres` in `mp-backend/`. These measurements exclude the database, network and browser.

For [view scope changes](architecture/QUERY_API_GO.md#saved-views), run the P0 PostgreSQL tests `TestSavedViewScope`, `TestTaskBoardViewScope`, `TestSavedViewBrowserDisplay`, `TestSharedFilterDelegation` and `TestSavedViewConcurrentReplacement`. Check private ownership, source visibility, browser-only settings, private filter links and stale versions. The P0 browser cases in `workspace-views.spec.ts` and `workspace-tasks.spec.ts` verify scope changes and reloads. P1 scenarios in `RecordList.test.tsx` cover the menu, rejected input and automatic saves.

For [view filters](architecture/RECORD_VIEWS.md#view-filters-and-smart-filters), P0 PostgreSQL tests `TestBuiltinViewFilter`, `TestBoundViewFilters` and `TestTaskBoardViewFilterTotals` cover automatic tabs, shared boards, full column totals with a one-card page, visibility loss and stale replacements. The Chromium scenarios in `workspace-views.spec.ts`, `workspace-builder-board.spec.ts`, `workspace-calendar.spec.ts` and `workspace-tasks.spec.ts` check opening and cancelling the editor in row views, tab changes, reloads, concurrent edits and the intersection with temporary criteria. P1 tests in `RecordList.test.tsx` and `Tasks.test.tsx` cover legacy references, a missing definition and the first authorized query.

For task quick entry, P0 Chromium coverage in `workspace-tasks.spec.ts` checks a known stage requirement, cancellation, a delayed draft update, an extra required field and one final creation in both locales. Include an empty formatted description and an issue from another record. P1 tests in `Tasks.test.tsx` cover delayed draft creation, forbidden inputs, a changed condition after cancellation, false, zero and placement.

For [column conditions](architecture/GO_PRESENTATION.md#column-conditions), run the P0 [PostgreSQL tests](../mp-backend/internal/postgres/kanban_conditions_test.go) and `TestInstallationKanbanConditionsAcrossRestart` in `internal/app` with isolated services. Check creation, repeated entry, unchanged state, prepayment, stale previews, API key and workflow writes, hidden inputs, import validation and skipped reads for disabled conditions. The P0 Chromium cases in `workspace-builder-board.spec.ts` and `workspace-tasks.spec.ts` check publication across tabs, editing a stage with a saved hidden exit and creating a named column with conditions.

P0 PostgreSQL cases cover exact task stage and board unlinking (`TestKanbanTaskUnlink`), preparation during validation and draft reads (`TestKanbanPreparedProjection`), suppressed workflows on import (`TestKanbanImportPreviewSkipsPreparation`), partial drafts and assignee lookup (`TestKanbanPartialDraft`, `TestKanbanAssigneeCandidates`), destination-only fields (`TestKanbanTargetFieldAccess`) and manual order with booking confirmation (`TestKanbanManualTaskBookingBacklog`).

For [required fields](architecture/GO_PRESENTATION.md#required-fields), run the P0 [PostgreSQL tests](../mp-backend/internal/postgres/kanban_required_test.go), `TestKanbanRequiredAfterPreparation` and `TestInstallationKanbanRequiredAcrossRestart`. Check missing values, zero, shared route requirements, implicit task stages, denied fields, stale versions and atomic rollback. The P0 Chromium cases in `workspace-builder-board.spec.ts` and `workspace-tasks.spec.ts` cover ordinary drops, pipeline moves and task outcomes, including cancellation and retry. P1 component tests cover the independent editor switches.

For [related task conditions](architecture/GO_PRESENTATION.md#related-task-conditions), the P0 [PostgreSQL tests](../mp-backend/internal/postgres/kanban_relations_test.go) cover different boards, a single matching subtask, an empty family, implicit columns, a pending parent edit, stale previews, API permissions and private inputs. Run `TestTaskCompletionPrivateChild` and `TestTaskCompletionTransitions` alongside them. The P0 Chromium case in `workspace-tasks.spec.ts` creates both conditions, reloads the editor and checks a non-administrator. P1 cases in `Filter.test.tsx` cover editing negated groups and preserving unreadable predicates. The P0 [installed scenario](../mp-frontend/e2e/task-column-conditions-live.ts) checks the subtask’s column on a second board in the same list and returns to the parent’s board to save and reopen a rule. Verify that the server refuses the parent move until the subtask leaves the blocking column, then accepts the same parent version.

For [column automations](architecture/GO_WORKFLOWS.md#column-automations), run the P0 [PostgreSQL tests](../mp-backend/internal/postgres/kanban_automations_test.go) and `TestInstallationKanbanAutomationsAcrossRestart` with isolated services. Check creation, re-entry, implicit task columns on status edits, reorder, the final candidate, hidden relationships, rollback, retries, trigger overlap, queue processing and lookup counts with each switch disabled. P0 Chromium cases in `workspace-builder-board.spec.ts` and `workspace-tasks.spec.ts` exercise all three editors across reload. The P1 `PipelineSettings.test.tsx` case checks published versions and phase eligibility.

For [pipeline transition rules](architecture/GO_PIPELINES.md#transition-rules), run the P0 PostgreSQL tests `TestPipelineTransitionConditions`, `TestPipelineTransitionProcesses`, `TestPipelineTransitionTaskCompletion`, `TestPipelineTransitionWorkflowCommand`, `TestPipelineHTTPWorkflowReplay`, `TestKanbanPipelineRequired` and `TestPresentationManualBoardPipeline`. Compare two routes to the same stage, independent switches, prepared values, concurrent edits, task outcomes and newly opened children. Check that a failed move preserves the position and history and a retried API command starts only one process. The P0 Chromium scenario in `workspace-builder-board.spec.ts` edits a route with a legacy hook, publishes it and reopens both phases after reload. P1 tests in `PipelineSettings.test.tsx` and `PipelineStrip.test.tsx` check eligible processes and separate failure messages.

For [allowed transitions](architecture/GO_PRESENTATION.md#allowed-transitions), run the P0 [route tests](../mp-backend/internal/postgres/kanban_routes_test.go), `TestKanbanBrowserAndIntegration`, `TestKanbanDisabledQueries`, `TestKanbanTaskStatusConditions`, `TestPipelineDisableAndRestoreRoute`, `TestPipelineVisibilityAndRoleFence` and `TestInstallationKanbanRoutesAcrossRestart` with isolated services. Check named columns sharing one outcome, entry and exit on status edits with no stage ID, return moves, the backlog, a suspended switch and a rejected API change. The P0 Chromium cases in `workspace-builder-board.spec.ts` and `workspace-tasks.spec.ts` check destination marks, preserving conditions and graph details, scope across views and factory overrides. Run P1 `BoardWip.test.tsx` for the complete route editor.

For [Kanban](architecture/RECORD_VIEWS.md#kanban), the P1 Chromium scenarios in `workspace-builder-board.spec.ts`, `workspace-tasks.spec.ts` and `workspace.spec.ts` check column height and insets after resizing the window and the record card, including a narrow related-record dialog. Check fixed width, the compact header in both themes, the separate aggregate row, its absence when disabled, pointer cursor changes, keyboard cancellation and the saved insertion point after a late card resize. Check independent scrolling to the final card, return from a record, column and board pagination, quick entry, drag and drop, and cancellation of field edits during board creation.

The same P1 scenarios cover square and portrait covers, avatar placement, ordered local and related values, hidden fields, blank and zero values, long text, scoped task fields, and inline tag and schedule edits across a reload. Run the PostgreSQL P0 `TestKanbanCardFieldRules` for visibility and editability across pages without exposing extra rule inputs.

The P1 tests in [board-move.test.ts](../mp-frontend/src/workspace/board-move.test.ts) check decimal sums, reordering and out-of-order totals. The P0 [board access tests](../mp-frontend/src/workspace/page-rights.test.tsx) cover a delayed page and invalidation of grants. In Chromium, delay preview and commit separately, inspect both columns before the response and check rollback and retry. The P1 quick entry cases exercise CRM sources, individual columns, reload and reduced motion. Verify foreground progress separately from idle updates and check transient feedback in `Feedback.test.tsx`.

For stalled moves, P0 tests in `Tasks.test.tsx` and Chromium scenarios in `workspace-builder-board.spec.ts` and `workspace-tasks.spec.ts` control the clock and withhold a response. Verify rollback, release of the task lock, cancellation, recovery after a lost acknowledgement, a failed follow-up read and a manual retry without automatic replay. P1 checks cover equally sized column actions on light and dark backgrounds and focus restoration when closing the menu.

The P1 CRM scenarios include 30 of 200 cards, an isolated retry, a manual move across a page boundary, a rejected keyboard move, concurrent changes, a new filter and short pages in expanded relations. Run `Boards.test.tsx` for P0 access changes and P1 cursor recovery. With disposable PostgreSQL and Redis, run the P0 [`TestKanbanContinuationAcrossBrowserSessions`](../mp-backend/internal/app/board_integration_test.go) HTTP scenario for exact counts, a second session's boundary move and stale cursor rejection. Run `TestPresentationBoardPositions`, `TestPresentationManualBoardRights`, `TestPresentationManualBoardPipeline` and `TestPresentationPermissions` for the underlying storage checks.

The P0 [installed Kanban scenarios](../mp-frontend/e2e/kanban-live.ts) run through the disposable installation guard in [auth-live.spec.ts](../mp-frontend/e2e/auth-live.spec.ts). Verify counts and sums across two pages after a saved filter, local search, clearing and reload. In **Configure**, preview and publish a pipeline transition condition and a process that fills a required balance with zero before saving. Reopen the route after reload. Check that the move form combines stage and route requirements and omits the prepared field. Make a required field editable only at the destination and verify its rule state in the preview, the receipt and a fresh read. Verify that cancellation and a rejected decision leave the stage, version and history intact. Correct the decision in the same form and compare the preview with the committed transition. On a named task board, check quick entry, a move between two open columns, shared and personal column visibility and independent search in an administrator session and a read-only session.

For [related board totals](architecture/GO_PRESENTATION.md#totals-for-a-relation-table), run the P0 `TestPresentationBrowserRoutes` contract test to verify that grouped charts preserve the full relation scope and reject malformed or incompatible selections. Use `TestPresentationRelationTotals` in PostgreSQL for the P0 measure with a restricted member, an unrelated target, search and a stale card.

For [board settings](architecture/RECORD_VIEWS.md#kanban), run P1 Chromium scenarios in `workspace-builder-board.spec.ts` and `workspace-tasks.spec.ts` for both field pickers, isolated display choices, keyboard and pointer reordering, insertion with a personal order, typed totals, the provisional order after a transition preview, moves with read-only task positions, collapsed backlog counts and automatic task sorting. P0 cases cover source version conflicts, loss of update rights, independent display and limit writes and replay after a lost limit response. Run `BoardWip.test.tsx` for metadata review and `TestNamedBoardSort` for the browser request contract. With disposable PostgreSQL, run P0 `TestTaskBoardAssigneeCapacity` and `TestTaskBoardOwnerUpgrade` for hidden tasks, reassignment, restoration, limit removal and existing boards, plus P1 `TestTaskBoardColumnPages` for automatic and manual ordering.

P0 view checks include `TestTaskBoardPersonalBindingPrecedence`, `TestSavedViewBrowserDisplay` and `TestShareSavedView` with PostgreSQL. Verify personal precedence, malformed display settings and inaccessible color predicates. In `Tasks.test.tsx` and `RecordList.test.tsx` check scope changes, unavailable filters, preference failures and navigation while saving. The P1 Chromium checks in `workspace-views.spec.ts`, `workspace-builder-board.spec.ts` and `workspace-tasks.spec.ts` cover Escape, explicit discard and disabled controls while saving.

For column menus, P1 Chromium scenarios in `workspace-builder-board.spec.ts` and `workspace-tasks.spec.ts` cover adjacent insertion, two views of one catalog, the stage palette, rule edits on protected statuses, partial rule changes on named columns, unavailable actions, denied writes and stale revisions. With disposable PostgreSQL, run the P0 `TestInsertTaskStageBetweenDenseColumns` and `TestTaskBoardOwnerUpgrade` checks for atomic insertion and an existing board without colors. Run `TestBrowserAdministratorPublishesDurableMetadata/kanban_stage` for the P0 browser HTTP preview and publication of a shared catalog and the second graph together.

For the [query toolbar](architecture/RECORD_VIEWS.md#view-filters-and-smart-filters), P1 scenarios in `workspace-views.spec.ts`, `workspace-search.spec.ts`, `workspace-tasks.spec.ts`, `workspace-builder-board.spec.ts` and `workspace-calendar.spec.ts` check both themes, keyboard operation, narrow layouts, commands, period navigation and requests after toggling or clearing filters. Verify that favorites and the saved order survive clearing temporary conditions.

For [task board columns](architecture/GO_TASKS.md#task-board-columns), run the P0 `TestRecordGraphThroughBrowserAndPublicAPI/task_column_pages` HTTP scenario with two sessions and the PostgreSQL tests `TestTaskBoardColumnPages`, `TestTaskBoardMeasureVisibility`, `TestTaskBoardLongColumns`, `TestTaskWorkspaceUnassignedChecksFieldScopeBeforeCounting` and `TestPrivateTaskListMembership`. Combine a local search and filter on a limited page and verify that the column count and sum use the same selection. Compare the single-card column and 2,000-card column with their initial totals and revisions. Check complete sums after another session moves a task, hidden values, dynamic visibility and projection-independent grouping. Cover a same-count reorder, stage fallback, hidden values and changes to list membership. In `workspace-tasks.spec.ts`, P0 checks the preview and saved position at a delayed page boundary with a required result. P1 checks independent continuation, retry, counters and the neighbouring viewport across live updates and return from a card. The isolated installation in `auth-live.spec.ts` compares the By assignee and Week column headers with the real API after task completion.

The P1 [board component scenarios](../mp-frontend/e2e/board.spec.ts) run in Chromium with 4,001 cards of varying heights. They check the DOM size, both draggable scrollbars, reading position after an order or height change, pointer autoscroll, drop order after a late height measurement, immediate release in another column, keyboard moves across a page boundary, cancellation and empty targets.

P0 Chromium scenarios in `workspace-views.spec.ts` and `workspace-tasks.spec.ts` check that bulk input stays locked during a delayed write, a booking retry preserves the backlog choice after a lost response and required quick entry fields respect grants. P1 checks in `workspace-navigation.spec.ts`, `workspace-views.spec.ts`, `workspace-workflows.spec.ts`, `workspace-identity.spec.ts` and `workspace.spec.ts` cover [button geometry](architecture/CLIENT_RUNTIME.md#control-primitives), focused menu colors, ellipsis expansion, header sizing and empty related tables with and without wide columns.

For [list appearance](architecture/RECORD_VIEWS.md#connected-workspace), run `RecordList.test.tsx`, `Tasks.test.tsx` and the Chromium scenarios in `workspace-views.spec.ts` and `workspace-tasks.spec.ts`. P0 covers row permissions, priority, relative and dated reminders, navigation from the notification to the digest and weekly recurrence writes, reopening the card, grouped rows and inactive legacy projections. P1 covers narrow panels, indentation, titles and circular quick entry and comment buttons in Chromium. Run `CardSchedule.test.tsx` and `card-schedule.test.ts` for P1 date selection, reminders and monthly rules. The isolated installation in `auth-live.spec.ts` checks status grouping after reload.

For grouped lists, P0 Chromium cases in the same view and task suites cover a repeated row with withdrawn permissions, scoped choices and a reorder that preserves a parent in a different group. P1 covers separate disclosure of groups and branches across page boundaries, nested selection, aligned columns and the subtotal on narrow and wide screens. Run `RecordList.test.tsx`, `record-outline.test.ts`, `Tasks.test.tsx` and `task-order.test.ts` for exact decimal sums, unavailable currencies, field visibility, navigation and ordering.

For [view errors](architecture/CLIENT_RUNTIME.md#record-views-and-feedback), P0 tests in `record-live.test.ts`, `RecordList.test.tsx` and `Calendar.test.tsx` cover selection changes, immediate retry and loss of access. The Chromium scenarios in `auth.spec.ts`, `workspace-views.spec.ts`, `workspace-builder-board.spec.ts`, `workspace-tasks.spec.ts`, `workspace-calendar.spec.ts` and `workspace-resource-category.spec.ts` distinguish missing pages from failed reads, retry only the requested data and check that invalidated rows stay hidden. The P1 layout checks cover retained headings, period controls and partial results.

For [continuous lists](architecture/RECORD_VIEWS.md#connected-workspace), P0 covers short pages, retry, late replies after changing the selection, live boundary changes and loss of access in `RecordList.test.tsx` and `Tasks.test.tsx`. Run `TestRecordGraphThroughBrowserAndPublicAPI/list_continuation` in the `application` group for the real socket cursor, browser projection rules and integration contract. The Chromium scenarios in `workspace-views.spec.ts` and `workspace-tasks.spec.ts` cover more than 200 rows, selection, card navigation and position. P1 covers branch folding across pages, the separate table pager and gallery controls.

For [related tables](architecture/LAYOUTS.md#related-tables), run `TestLivePageRelationChanges` and `TestPresentationRelationTotalsAcrossPages` with PostgreSQL. Use `record-live.test.ts`, `presentation.test.ts` and `workspace.spec.ts` to verify consecutive field notifications, shared dependency subscriptions, one count per selection, no idle HTTP polling and a live update preceding the cell save response.

P0 [discussion tests](../mp-backend/internal/postgres/collaboration_test.go) cover author and administrator access, hidden User identities, version conflicts, migration, attachment cleanup and nested replies. Run `TestRecordGraphThroughBrowserAndPublicAPI/private_task_comments` with disposable PostgreSQL and Redis to check both transports and WebSocket invalidations. The [client tests](../mp-frontend/src/workspace/Activity.test.tsx) cover read-only discussions and preserved edits. The [Chromium scenario](../mp-frontend/e2e/workspace.spec.ts) uses separate contexts with controlled HTTP and socket responses to verify updates for a second reader and reopening a thread.

For [record history](architecture/GO_HISTORY.md#browser-history), P0 PostgreSQL tests `TestRecordHistoryGraphAndLifecycle`, `TestRecordHistoryIncrementalMembership` and `TestRecordHistoryRechecksCurrentPermissions` check inverse and polymorphic changes, filtering and hidden targets. Run [Activity tests](../mp-frontend/src/workspace/Activity.test.tsx) and the Chromium [card history cases](../mp-frontend/e2e/workspace.spec.ts) for keyboard disclosure, equal labels, navigation, filtering and access changes after reload.

For Go collaboration, use the disposable PostgreSQL and Redis fixtures in the [backend guide](../mp-backend/README.md#verification). Run `go test -race -count=1 -run 'History|Collaboration|Push|Live|PassiveSession|BrowserAdministratorPublishesDurableMetadata|WebContract' ./internal/postgres ./internal/api/web ./internal/core/push ./internal/iam ./internal/app ./tools/webopenapi`. The browser test uses real session cookies and a loopback WebSocket to compare two users, deny an unrelated group, replay a change and handle a stale save and deletion. The Web Push tests use a local TLS receiver. They do not contact user devices.

For CLI changes, run the [Go module checks](../mp-backend/README.md#verification) from `mp-backend/`. Run `bash scripts/ci/test-go.sh application` from the repository root for the process and service tests. Include the [production image check](#installation-upgrades-and-recovery) for changes to startup, migration, maintenance or storage.

For [quick task entry](architecture/GO_TASKS.md#browser-workspace), run the P1 Chromium scenarios in `workspace-tasks.spec.ts` for popup visibility in both themes, a single form focus outline, absence of extra settings, consistent tag colors and button size across draft creation, picker focus and expansion with and without reduced motion, rapid cancellation, keyboard input and the toolbar creation mode. P0 scenarios check duplicate submissions, retry after refusal, a short daylight-saving day and an independent deadline with duration in seconds. Run `Tasks.test.tsx` for list, subtask and column placement.

For [card opening modes](architecture/RECORD_CARDS.md#panel-and-navigation), run the P0 checks `TestUpgradeLegacyCardOpeningOnce` and `TestBrowserAdministratorPublishesDurableMetadata` with disposable PostgreSQL and Redis. Verify shared settings, catalog defaults, invalid modes and persistence after restart. Check `TestLegacyPresentationRecordOpening` for legacy imports. P1 coverage in `Builder.test.tsx`, `RecordList.test.tsx` and the Chromium cases in `builder-fields.spec.ts` and `workspace*.spec.ts` exercises all eight choices, direct entry points and linked opening and creation from both kinds of source card with controlled API responses. Check return to the same calendar month, long board columns, the initial pipeline stage and task placement after a denied CRM link. With disposable PostgreSQL, run the P0 `TestDraftTaskContextCRMBoardColumn` for CRM board placement, priority and schedule after a fresh column query. The P0 [installed card scenario](../mp-frontend/e2e/card-sources-live.ts) runs in a fresh session after the sign-in scenario in `auth-live.spec.ts`. It checks persisted Task settings, quick entry in the second open column of a new list, priority and all-day dates after reload, absence of toolbar creation under the factory Task settings and reopening the same task on the board and in the global calendar. The controlled `workspace-tasks.spec.ts` cases also exercise toolbar creation with explicit permission in metadata.

In [workspace.spec.ts](../mp-frontend/e2e/workspace.spec.ts), verify that the creation card has a single **Save** in the footer. Check that it patches pending edits before the final save and that a rejected save preserves the accepted draft across reload. Close an untouched draft, then cancel and confirm the prompt on an edited one. Check that closing after a failed save and reload still prompts and that a missing or changed draft never causes a second deletion. Check the header and selector when switching related types in a panel and in a dialog. For [layout editing](architecture/LAYOUTS.md#editing-a-card), check both entry points, the absence of a separate account menu on the card and pending edits across panels and dialogs until sidebar Save or Cancel.

For [live card rules](architecture/FIELD_VALUES_GO.md#local-updates-from-the-record-schema), the P0 Chromium scenarios in `workspace.spec.ts` check both base states on new and saved records, including requiredness, cancellation before blur and the absence of writes during input. The P0 client tests in `useCalculationPreview.test.ts` cover channel and capability limits, persisted and current options, and private conditions. Check P0 relation creation with `TestRelationCreationCondition` on PostgreSQL and the unsaved input scenarios in `workspace.spec.ts`. Verify that the browser receives the local toggle, only relevant server input changes request a preview and field and inverse restrictions still apply. Run `record-colors.test.ts` for the shared scalar filter. The P0 backlog scenario in `workspace-calendar-resources.spec.ts` checks initial focus, Tab to the privacy notice and Escape in both states.

For [leaving a saved card](architecture/RECORD_CARDS.md#editing-and-leaving), the P0 [Chromium scenarios](../mp-frontend/e2e/workspace-card-leave.spec.ts) hold title, single relation and membership writes while closing or choosing a row in the table or list. Check that Back returns to the list after switching rows during the opening transition or after a delayed save. Cover repeated clicks, changes to the live window, validation, access denial, conflict and a correction after failure. After a lost PATCH response and revoked access, verify the save confirmation, a single permission refresh and departure without reloading private data. P0 [PostgreSQL tests](../mp-backend/internal/postgres/records_replay_test.go) check receipt isolation by actor, key and command, including pending publication. P1 `records.test.ts` checks the retry headers and rejects unmarked acknowledgements. Use `CardLayout.test.tsx` for concurrent edits and `relation-clear.spec.ts` for a combined change on Enter. The [isolated installation](../mp-frontend/e2e/auth-live.spec.ts) holds a real write response through the live list update and verifies the restored value after closing and reloading.

For [table rendering](architecture/TABLES.md#rendering-the-viewport), the P1 Chromium cases in `workspace-views.spec.ts` and `workspace.spec.ts` check the Maia table structure, row selection across pages, sticky columns, header dividers, floating row menus and their return bounce, uniform menu row heights, opaque field pickers, dark hints, reduced motion, drag and resize, totals, cell dimensions during editing and loading at desktop and narrow widths. Use `shell-theme.test.ts` for the default and customized table surfaces.

For [record navigation](architecture/RECORD_CARDS.md#panel-and-navigation), run the P0 client cases in `card-navigation.test.ts` and the P1 Chromium scenarios in `workspace-tasks.spec.ts` and `workspace-search.spec.ts`. Verify that successive CRM task selections and search results across objects keep the same panel element. Check a delayed target schema, equal IDs on different objects, one-step Close or Back and preservation of a parent draft.

For nested cards, the P1 [workspace scenarios](../mp-frontend/e2e/workspace.spec.ts) check Back and Close, tab and scroll restoration, repeated visits to a saved record from a child draft, and cancellation. P0 scenarios cover a rejected graph write and retry with the same identities, creation with a saved parent and editing a child in the root draft. Run `TestRelatedCreationAppliesPipelineAndInverse` and `TestRecordGraphThroughBrowserAndPublicAPI/stateful_drafts` with disposable PostgreSQL and Redis to verify persistence and rollback.

For [record ownership](architecture/GO_METADATA.md#record-ownership-switches), the P0 Chromium case in `builder-fields.spec.ts` checks both switches and reserved field keys with controlled responses. Run `TestManager.*Ownership` in `internal/core/metadata/instance` for publication, legacy bindings and key conflicts. The `group_rights` scenario of `TestBrowserAdministratorPublishesDurableMetadata` checks access and retained relation values through the Go API with disposable storage.

For [calendar creation](architecture/GO_PRESENTATION.md#object-and-global-calendars), run the P0 [installed browser check](../mp-frontend/e2e/calendar-create-live.ts) through the guarded `auth-live.spec.ts`. Check saved times in the Tokyo time zone, reopen each event after reload, and compare Inbox and named list rows through the task API. With disposable PostgreSQL run `TestTaskWorkspaceScopesAndBoards`, `TestTaskWorkspaceCRMTree` and `TestPresentationCalendarDuration`. The P0 [controlled Chromium scenarios](../mp-frontend/e2e/workspace-calendar.spec.ts) check the previous local date in Los Angeles, the default duration, 15 and 270 minute selections, denied targets, independent card modes, a stable frame and header when the mode stays the same, restored input and cancellation. P1 [mapping cases](../mp-frontend/src/workspace/calendar-model.test.ts) cover a short civil day, Inbox paging and duplicate task IDs.

For [calendar timing](architecture/PREFERENCES.md#calendar-timing), run the P0 checks in `Calendar.test.tsx` and [workspace-calendar.spec.ts](../mp-frontend/e2e/workspace-calendar.spec.ts) for shared defaults, invalid values, permissions, both editors, rounding and timed edge drags. Use the guarded [installed browser scenario](../mp-frontend/e2e/auth-live.spec.ts) for two tabs and persistence after reload. Verify the shared pair across accounts with `TestBrowserAdministratorPublishesDurableMetadata/theme_defaults_and_personal_preferences` and check interval writes with `TestPresentationCalendar` and `TestPresentationCalendarDuration` on disposable services. Keep planning coverage in `workspace-calendar-resources.spec.ts` and `workspace-calendar-gantt.spec.ts`.

For the [Calendar switch](architecture/GO_METADATA.md#calendar-switch), P0 checks in [metadata publication](../mp-backend/internal/core/metadata/instance/calendar_test.go) cover reserved keys, old bindings and repeated activation. Run `TestBrowserAdministratorPublishesDurableMetadata/calendar_retains` with disposable storage for values in the trash, restoration, a separate deadline and an all-day event. P1 Chromium scenarios in `builder-fields.spec.ts`, `workspace-builder-board.spec.ts` and `workspace-calendar.spec.ts` cover validation, the Tasks dependency and the all-day row with controlled responses.

P0 `TestFunctionTranslations` and `TestExpressionFunctionsRequireReadScope` verify argument hints and the API catalog. Check the English and Russian formula scenarios in Chromium for menu hints, indexed insertion and the wait for publication. Check that a pending index job resumes after reload.

Run the P0 `TestIntermediatePowerLimit`, `TestFormulaContractPowerLimit` and `TestFormulaContractIndexedFailure` for oversized nested powers, historical projections and indexed diagnostics. `TestVerifyCatalogDetectsMissingAndDamagedStorage` checks registration on upgrade. In Chromium the P1 builder publication scenario in `workspace-builder-board.spec.ts` compares localized DURATION and DATE_DIFF signatures and help in both languages.

The P0 `TestFormulaContract` exercises the complete catalog with common examples for draft previews, stored and virtual SQL results, recalculation and typed filters. The same records, filter results and diagnostic addresses must survive migration to PostgreSQL and a restart with an empty metadata directory. Compare the six Rollups and the ordinary decimal formula against the same examples. Run `TestQueryProjectedMembers`, `TestQueryFilterStoredValuesAndVisibleMembership` and `TestLiveClockInputs` for hidden inputs, short-circuit evaluation and clock refresh.

For dates and filter arithmetic run P0 tests `TestDateFormulaFunctions`, `TestInvalidClockArity` and `TestQueryNumericExpressions` in Go and with disposable PostgreSQL. Include fractional seconds, opposite argument orders, time offsets and dates a century apart.

Run `TestIndexedProjectionDiagnostics`, `TestStoredCurrentTimeDependencies`, `TestClockProjection` and `TestFormulaClockFilter` for invalid paths, time-dependent calculations and filter refresh. The builder publication test in `workspace-builder-board.spec.ts` selects the indexed field in Chromium.

Run the P0 PostgreSQL tests `TestDraftIndexedMemberDistinguishesHiddenFromMissing`, `TestRelationOrderPolymorphicAndSelf` and `TestRelationOrderIndependentEnds` with disposable storage. Check that the draft omits an inaccessible attribute without shifting the next index and returns null for a missing position. Reopen one-sided polymorphic and self-referential lists after swapping members. Reorder each end of a many-to-many relation separately, then compare names and prices after editing linked records.

For ordered relations run the P0 PostgreSQL tests `TestStoredJoinExpressionProjectsInLiveCard` and `TestInverseFKOrderSurvivesTrashAndReattachment` with disposable storage. Compare stored and virtual results against card order with reversed UUIDs, reorder, restore and relink. Run the P0 Chromium [relation collections](../mp-frontend/e2e/relation-collections.spec.ts) scenarios for manual moves and restricted members. P1 [relation control tests](../mp-frontend/src/ui/RelationControl.test.tsx) check that a missing member ID blocks reordering and that an unloaded member with a known ID keeps its position when visible neighbors move.

For [paired relations](architecture/GO_METADATA.md#relation-authoring-in-react), the P0 Chromium scenarios in `builder-fields.spec.ts` and `workspace.spec.ts` exercise both directions, field rules, shared layout settings and independent selection of existing records. Check the **Cascade delete** tooltip with both pointer hover and keyboard focus. With disposable PostgreSQL run `TestInverseCreationChecksBothFields`, `TestLifecycleCascade` and `TestCascadeLastPeerOnInverse` in `internal/postgres` for grant checks, last-parent deletion and ordinary unlinking. The P0 `paired_relation_settings` subtest of `TestBrowserAdministratorPublishesDurableMetadata` verifies repeated publication and manual changes on a saved pair.

For polymorphic inverses, the P0 [API upgrade test](../mp-backend/internal/app/polymorphic_inverse_integration_test.go) starts with stored links on two parent types. It checks key conflicts, repeated publication, retained edits, protected targets and creation followed by a move. Run `TestPolymorphicInverseDraftMove` in `internal/core/records` for draft membership. The P0 Chromium cases in [builder-fields](../mp-frontend/e2e/builder-fields.spec.ts) and [workspace](../mp-frontend/e2e/workspace.spec.ts) cover one switch per direction, the shared layout menu and typed source prefill with controlled responses. The P1 [builder tests](../mp-frontend/src/workspace/Builder.test.tsx) check defaults and the two creation directions on a new field.

For linked creation, the P0 [record relation tests](../mp-frontend/src/workspace/RecordRelation.test.tsx) and [Chromium scenarios](../mp-frontend/e2e/workspace.spec.ts) cover the available types, switching forms and card modes, preserving input after a denial and selecting existing records when creation is unavailable. Run the P0 integration test `TestPolymorphicCreationRechecksAccessBeforeSave` in `internal/postgres` against disposable PostgreSQL to verify that revoking read, creation or link permissions prevents both writes.

For [factory protection](architecture/GO_METADATA.md#factory-protection), run P0 Go tests `TestSparseFactoryFieldOverrideFollowsRelease` and `TestRecordPolicyControlsSystemRoles`. Check an override through publication and import, a change in the release policy and the permissions of a protected role. P0 [builder tests](../mp-frontend/src/workspace/Builder.test.tsx) check a single writable child, a reset and the archive command.

For P1 editor coverage, run [TestSettingsEditorInventory](../mp-backend/resources/editors_test.go) and `Builder.test.tsx`. Match editable object, field and type properties to the [inventory](../mp-backend/resources/testdata/editor-inventory.json), verify client exports and exercise the parameter matrix against shipped field type declarations, including decimal places, numeric and collection bounds, generated values, currency and phone defaults, display choices, description and editability, the object title, search fields, task and access switches, and check that one save carries the selected switches. Verify that a rename preserves legacy Kanban defaults without exposing controls for them. Check inherited and explicit grouping and totals in the P1 expanded relation scenarios in `workspace.spec.ts`. The default-value and technical settings scenario also checks nested API, query and presentation controls. Run `TestRecordHistoryHonorsShowInFeed` with PostgreSQL for the effect on history.

For [dynamic rules](architecture/FIELD_VALUES_GO.md#dynamic-rules), P1 Chromium cases in [builder-fields.spec.ts](../mp-frontend/e2e/builder-fields.spec.ts) check unsaved defaults, condition labels, global hiding and mutually exclusive write modes. Open a short text field with both a default and a formula control and check the console for duplicate keys. P0 PostgreSQL tests `TestDynamicEditabilityInvertsBaseWithinChannel`, `TestDynamicEditabilityWriteChannels` and `TestWorkflowUsesFinalEditability` check the final values and the write restrictions for browser, API and workflow changes.

Run the P0 [catalog tests](../mp-backend/internal/app/catalog_migration_test.go) with disposable PostgreSQL. In `TestCatalogDatabaseRestart`, check separate storage for all four predicates. In `TestMigrationResumesAfterCommitAndCleansVerifiedSources`, verify that retry preserves the previous condition, adds `$persisted` only once and keeps the role key locked. Run `TestTransitionRetiresOnlyCreationLockChoice` for the declaration change. With Redis as well, run [TestCreationLockThroughNativeTransfer](../mp-backend/internal/app/native_transfer_integration_test.go) and verify that both HTTP clients receive 403 when changing an initially empty or populated field after creation.

For [object and field archives](architecture/GO_METADATA.md#browser-object-builder), run the P0 Chromium cases in `workspace-builder-board.spec.ts` and `builder-fields.spec.ts` for the old metadata link, delegated access, reopening and restoration. With disposable PostgreSQL, `TestCatalogArchiveRestoreAndDependencies` checks record values after field and object recovery and `TestCatalogArchiveSavedView` checks removal of visual placements from saved views, cards and related tables while retaining blocking dependencies. Run [TestArchiveReportsFormulaLocation and TestArchiveReportsWorkflowStep](../mp-backend/internal/postgres/catalog_purge_test.go) to check that the rejection identifies the expression or workflow step to edit. The P1 browser and component tests in those frontend suites and `Builder.test.tsx` cover local searches by key or translated name, retained queries and pipeline editor navigation.

For [object autosave](architecture/GO_METADATA.md#object-autosave), run `Builder.test.tsx`, `BuilderSettings.test.tsx` and the [browser scenarios](../mp-frontend/README.md#checks) in `builder-fields.spec.ts` and `workspace-builder-board.spec.ts`. Delay publication and source reads independently. P0 browser scenarios cover lost changes during refresh and concurrent edits in two tabs. P1 component and browser checks cover repeated edits, focus and scroll, status messages and retry after a failed write. The P0 application integration test `TestBrowserAdministratorPublishesDurableMetadata` verifies stale revision rejection and reads all four switches again after restarting the HTTP service with a disposable PostgreSQL database.

For P0 conflicts after HTTP 409, run the Chromium cases in `builder-fields.spec.ts` and `workspace-identity.spec.ts` with controlled responses. Cover concurrent object names and the permission matrix opened from a role, an object and a field. Check cancellation, replacement and preservation of unrelated changes. Use `workspace-session.spec.ts` and `workspace-calendar.spec.ts` for preferences, shared appearance and calendar timing. Check catalog, tag and translation conflicts in `Builder.test.tsx`.

For a manual P0 check of [formula conflicts](architecture/GO_METADATA.md#object-autosave), open an ordinary short text field with an enabled formula in two sessions. Change its expression in one session and disable the formula in the other. Save both in sequence. Verify that the second editor must choose a complete formula. Cancel, check that the local draft remains, then retry and inspect the saved formula after reload.

For [leaving autosaved settings](architecture/CLIENT_RUNTIME.md#leaving-autosaved-settings), run the P0 Chromium scenarios in `builder-fields.spec.ts`, `workspace-session.spec.ts` and `workspace-search.spec.ts`. In the P0 component tests in `AutosaveNavigation.test.tsx`, correct an invalid value while React is applying a cancelled navigation and request two destinations in either order. In Chromium, delay each write independently. Check the profile, object manager and permissions tab, Back and Forward, sign-out and reload. Cover invalid input, network failure, HTTP 503, conflicting and independent edits after HTTP 409, recovery on the original page and opening a global result with a return to the saved object. The P1 favorites scenario in `workspace-builder-board.spec.ts` checks keyboard navigation through to the loaded card.

For login behavior, include `TestBrowserAdministratorPublishesDurableMetadata` in `./internal/app`. Its HTTP scenarios exercise account and IP restrictions, retry details and recovery. Use the application group for this test with real services and `go test -race -count=1 ./internal/api/web ./internal/iam` from `mp-backend/` for focused handler and IAM checks.

Exercise the [root record limit](architecture/RECORDS.md#root-record-limit) with `go test -race -count=1 -run 'RootRecord|BatchPermissionsAndJob|BatchPageConflict|RecordGraphThroughBrowserAndPublicAPI|BrowserRunsPagedImportAndExport|WebContract' ./internal/api/... ./internal/postgres ./internal/app ./internal/core/jobs/bulk ./tools/webopenapi`. Check the first 200 roots with their links, the continuation and full total, rejection of 201 explicit items, and background processing beyond that boundary.

For record query changes, use the disposable PostgreSQL and Redis settings above and run `go test -race -count=1 ./internal/core/expressions/... ./internal/core/metadata/... ./internal/postgres ./internal/api/... ./internal/app ./tools/webopenapi` from `mp-backend`. Include [shared filter examples](../mp-backend/internal/core/expressions/testdata/filter-cases.json) when changing operand semantics. The Go tests check these examples, compare stored queries with in-memory evaluation, cancel a blocked database read and exercise both HTTP contracts. Without the disposable services, integration tests can skip.

For [views](architecture/GO_PRESENTATION.md), [pipelines](architecture/GO_PIPELINES.md), [processes](architecture/GO_WORKFLOWS.md) and [integrations](architecture/GO_WEBHOOKS.md), use both disposable services and run the following from `mp-backend`.

```bash
go test -race -count=1 -run 'Presentation|Calendar|Pipeline|Workflow|PublicationRejectsAmbiguous|RecordKey|Webhook|Outgoing|OpenAPI|RecordGraphThroughBrowserAndPublicAPI|WebContract' ./internal/core/{presentation,pipelines,workflows} ./internal/postgres ./internal/api/... ./internal/adapters/outbound ./internal/app ./tools/webopenapi
```

The P0 PostgreSQL cases `TestFunctionalWorkflowVersion`, `TestFunctionalOutgoingVersion` and `TestFunctionalVersionsUpgrade` check working versions, reactivation with newer drafts and migration of layout-only changes. The P0 PostgreSQL cases `TestWorkflowGraphDelegation` and `TestWorkflowHistoryFollowsCurrentReadAccess` check history isolation for editors and ordinary accounts. `TestRecordGraphThroughBrowserAndPublicAPI` verifies action launches through both HTTP transports. The P1 [automation settings tests](../mp-frontend/src/workspace/Workflows.test.tsx) and [browser scenarios](../mp-frontend/e2e/workspace-workflows.spec.ts) cover tab access, publication status, local search across pages, returning from the editor, filtering history and launching from a working list.

For [workflow publication](architecture/GO_WORKFLOWS.md#publish-a-process), P0 [application tests](../mp-backend/internal/app/workflows_integration_test.go) verify that withdrawal blocks new browser actions, API actions and webhook deliveries, and that a pending approval follows its pinned route after a replacement. They also cover a concurrent publication without a revision change, stale edits and unfinished bindings across a refused publication. P1 component and Chromium scenarios cover the single publication dot, its accessible description, retry and local edits retained after two-tab conflicts on either revision or activation, including withdrawal of an older active version. P1 Chromium tests in `workspace-workflows.spec.ts` and `workspace-integrations.spec.ts` also cover a lost withdrawal response, HTTP 503 and retry, progress without moving the publish button and retained focus. The [live browser check](../mp-frontend/e2e/auth-live.spec.ts) uses the disposable installation marker to exercise draft recovery, publication, the launch catalog on the first edit and a saved template with a cleared HTTP binding.

For [event triggers](architecture/GO_WORKFLOWS.md#triggers-and-human-work), P0 PostgreSQL checks in [workflow_triggers_test.go](../mp-backend/internal/postgres/workflow_triggers_test.go) verify one start per committed change, rollback during journal binding, history and field permissions, clearing values, and separate edits. `TestPipelineHTTPWorkflowReplay` covers overlap with a pipeline hook. `TestWorkflowHTTPChangesAfterApproval` covers a single request after overlapping conditions. P1 checks cover assignment, card openings, the legacy trigger contract and the [browser editor](../mp-frontend/e2e/workspace-workflows.spec.ts) through saving and reopening. Run `Workflows.test.tsx` and `WorkflowNode.test.tsx` for available controls and HTTP modes.

For [automation templates](architecture/GO_WORKFLOWS.md#creating-an-automation-from-a-template), P0 cases in `Workflows.test.tsx` check creation grants and nested HTTP steps. Saving a copy preserves the method, timeout, body mode and field selection while removing integration identifiers, request literals and custom body text. P1 Chromium scenarios in `workspace-workflows.spec.ts` check the row menu on wide and narrow screens, cancellation, a separate inactive save and missing settings after reload.

For [action settings](architecture/GO_WORKFLOWS.md#editing-and-running-in-the-browser), P0 `TestWorkflowActionDelegation` verifies restricted reads, graph preservation, unfinished webhook settings and publication permissions. The P0 browser scenario creates an action without reading the process catalog or draft. P1 browser and component scenarios verify direct links, retry after failed reads and writes, cancellation with unfinished parameters, return to the filtered list and focus restoration. They also check the shared palette and icon search, the saved preview and the launch button.

For [named actions](architecture/GO_WORKFLOWS.md#named-actions), P0 `TestRecordGraphThroughBrowserAndPublicAPI` checks two keys on one workflow, separate browser and API discovery, idempotency across placement changes and withdrawal. P0 `TestWorkflowNamedActionDelegation` checks grants, graph isolation, stale edits and the worker queue. P0 `TestWorkflowNamedActionUpgrade` verifies migration detection, repeated application, preservation of a draft, a publication and an acknowledged job, then refusal of a replacement table. P0 `TestWorkflowNamedActionInputsAcrossRestart` checks parameter compatibility, durable settings and exactly one record write after replacing the publication. P0 [independent action tests](../mp-backend/internal/postgres/workflow_standalone_test.go) cover creation, delegation and migration. P0 [subscription tests](../mp-backend/internal/postgres/action_subscribers_test.go) check active and previous versions, compatibility and access. P0 [dispatch tests](../mp-backend/internal/postgres/workflow_dispatch_test.go) check replay across concurrent launches, one dispatcher wake per committed batch, withdrawal and API grants. P1 `TestCommittedJobWakesIdleRunner` covers immediate dispatch between polls. P1 `Actions.test.tsx` checks prompt retry after a pending first step and silent direct launches. P0 Chromium scenarios in `workspace-workflows.spec.ts` check revoked permissions, independent creation and sequential forms from multiple subscribers. P1 scenarios there and in `Workflows.test.tsx` cover saving settings without a graph write, choosing API or button placements, reopening the dialog and preserving the other command. The disposable installation in `auth-live.spec.ts` checks the subscribed button against the real launch catalog before and after withdrawal, checks that a single launch sends exactly the two checked IDs and reads the resulting run. A card action also opens and submits an inline form on the signed-in account.

For [global actions](architecture/GO_WORKFLOWS.md#global-actions), P0 `TestWorkflowNamedActionDelegation` checks editing, execution and withdrawal of object access. P0 `TestRecordGraphThroughBrowserAndPublicAPI` checks discovery by authorized and restricted keys, rejection of row IDs, preview, execution and replay across both transports. P0 Chromium scenarios in `workspace-workflows.spec.ts` check the disabled command and its hint before subscription, run the same command in settings and over an open card, compare the submitted inputs and check that the rail button disappears when only contextual or API commands remain. The disposable installation in `auth-live.spec.ts` creates a global button and verifies its run over a saved card through the browser API. P1 `Workflows.test.tsx` covers delegated creation and read-only access.

For [saved card commands](architecture/RECORD_CARDS.md#header-commands), the P0 Chromium scenarios in `workspace-workflows.spec.ts`, `workspace-identity.spec.ts` and `workspace.spec.ts` check the submitted record ID, duplicate launch prevention, directory rights, withdrawal and the authorized delete or archive preview. The [disposable installation](../mp-frontend/e2e/auth-live.spec.ts) publishes a User action, runs it from the signed-in account’s card and checks the run and the protected login field. P1 scenarios in those files and `workspace-calendar-resources.spec.ts` cover the order around system commands, group overflow, keyboard focus, width recovery and independence from the widget and row menu. Use `Actions.test.tsx`, `Identity.test.tsx`, `Personal.test.tsx` and `CardLayout.test.tsx` for launch inputs, permissions, favorites and retained controls during saves.

For [button launches](architecture/GO_WORKFLOWS.md#editing-and-running-in-the-browser), P0 `TestWorkflowSelectionButtonUsesPublishedInputs` checks required process inputs, access to every selected row, replay and a single write. P0 `TestRecordGraphThroughBrowserAndPublicAPI` verifies that additional API parameters on a shared command are required in v1 and excluded from the browser form. P1 Chromium scenarios in `workspace-workflows.spec.ts` compare the narrow and wide dialog layout, button preview and list appearance, check retrieval of API defaults and exercise explicit selection after changing the list search. P1 cases send the command without preview, retry the same body and key after losing the response, refresh rejected forms and exercise removal of a required input. Run `ColorIconField.test.tsx`, `Workflows.test.tsx` and `Actions.test.tsx` for shared controls, permissions and retries.

For [assignment monitoring](architecture/GO_WORKFLOWS.md#monitoring-assignments), the P0 `TestBrowserRunsPagedImportAndExportWithCurrentRecordAccess` case uses two sessions and the worker to verify administrator-only reads, the restricted response and refusal to answer for a colleague. `TestWorkflowGraphDelegation` checks delegated publisher access. The P0 [browser scenarios](../mp-frontend/e2e/workspace-workflows.spec.ts) check revocation, direct and remembered links, answering one's own branch and cancelling the root. The P1 `TestWorkflowInboxPaginatesParallelAssignmentsAcrossRestartAndAnswer` case also checks timer exclusion, pinned versions and the remaining assignment after an answer.

For [workflow assignments](architecture/GO_WORKFLOWS.md#workflow-assignments), the PostgreSQL `TestWorkflowInbox` and `TestWorkflowTaskMoveAsksForTypeThenOutcome` cases cover P0 access boundaries and stale answers, plus P1 delivery after restart and parallel pagination. The [task browser tests](../mp-frontend/e2e/workspace-tasks.spec.ts) cover P0 stale replies from two tabs, cancellation and revoked access. P1 scenarios check direct links, ordinary task completion, deferred answers, transient failures and the restricted inbox. The [workflow browser tests](../mp-frontend/e2e/workspace-workflows.spec.ts) cover the previous inbox link and successive questions on one task move. The P1 [assignment card tests](../mp-frontend/src/workspace/WorkflowAssignments.test.tsx) cover typed values, validation and draft retention. The [action tests](../mp-frontend/src/workspace/Actions.test.tsx) check inline prompts across inbox pages.

In [workflow_assignment_test.go](../mp-backend/internal/postgres/workflow_assignment_test.go), run P0 `TestWorkflowAssignmentUpgrade`, `TestWorkflowAssignmentLifecycle`, `TestWorkflowTaskDeletionCancelsParallelWaits` and `TestWorkflowAssignmentSourceValues` for completion guards, rollback, cancellation and protected substitutions. P0 `TestWorkflowAssignmentPageBudget` checks the browser byte limit, cursor and offset continuation after expanding descriptions, and masking in internal reads. Run P1 `TestWorkflowTypedAssignment` and `TestWorkflowAssignmentInList` for task attributes and Inbox placement. P0 `TestWorkflowCommandBodies` and `TestWebContract` check the browser-only deletion command. P0 `TestTaskTemplateTypedVisibility`, `TestWorkflowAssignmentChecksInitiatorFormulaInput`, `TestWorkflowAssignmentUsesReadableListEndpoint` and `TestWorkflowTaskTemplateHonorsAssigneeProjection` cover formula inputs, relation identities and field visibility in Inbox. P0 `TestWorkflowTaskMoveAssignmentCanRetryAfterListRestore` checks rollback and recovery when the placement of a move prompt becomes unavailable. The other P1 [template tests](../mp-backend/internal/core/workflows/assignment_test.go), `WorkflowNode.test.tsx`, `Workflows.test.tsx` and `workspace-workflows.spec.ts` check block editing, literal values, cursor insertion, legacy references and reopening the editor. On a connected installation save and reopen a template, run it and compare the stored task and assignee's card. Check both checkbox and action, dismissal, a second tab, cancellation and restoring from Trash.

For [batch delivery](architecture/GO_WEBHOOKS.md#batch-delivery), P0 [PostgreSQL tests](../mp-backend/internal/postgres/http_batches_test.go) compare individual requests with arrays for 21 records, separate launches and events, check encoded byte limits and retry the second batch under a shared quota, a lost response and HTTP 429. Check revocation in `TestOutgoingActionAccess` and data changes after a lost acknowledgment. The [application receiver](../mp-backend/internal/app/outgoing_integration_test.go) checks a workflow and both webhook recipients over loopback TLS with the browser and v1 APIs. Run `go test -race -count=1 -run 'WorkflowAndOutgoingHTTP|OutgoingActionAccess|OutgoingRechecksPublisher|BrowserRunsPagedImportAndExport|WebContract' ./internal/postgres ./internal/app ./tools/webopenapi` with disposable services. The P1 browser and component checks below also cover the batch size, template copies and independent controls. The disposable installation checks that a disabled rule’s preview produces a single-element array without contacting the configured URLs.

For [HTTP rate limits](architecture/GO_WEBHOOKS.md#address-rate-limits), the P0 [PostgreSQL scenarios](../mp-backend/internal/postgres/http_rate_test.go) use a controlled clock and private receivers. Exercise concurrent deliveries to one URL, signed and direct steps, independent recipients, restarts, transport retries, both forms of `Retry-After`, pauses longer than an hour, address replacement and cleanup. P0 adapter tests use a local TLS listener to verify the retry hint, including a malformed 429 body. With disposable PostgreSQL, run `go test -race -count=1 -run 'Workflow|Outgoing|Webhook|WebContract' ./internal/postgres ./internal/adapters/outbound ./tools/webopenapi`. Run `WorkflowNode.test.tsx`, `Workflows.test.tsx` and the P1 Chromium scenarios in [workspace-workflows.spec.ts](../mp-frontend/e2e/workspace-workflows.spec.ts) and [workspace-integrations.spec.ts](../mp-frontend/e2e/workspace-integrations.spec.ts) to check default controls, saving, reopening, replacing a private URL and copying a template. The [disposable installation](../mp-frontend/e2e/auth-live.spec.ts) saves and reloads a disabled rule with two addresses and a rate limit.

For [workflow HTTP bodies](architecture/GO_WEBHOOKS.md#workflow-request-bodies), P0 `TestNamedActionHTTPBodyRequiresChangeEvent` covers nested steps. P0 `TestWorkflowHTTPChangesRespectLiveFeedAccess` checks both action catalogs, settings authorization, preview and launch after a change-only publication, and delivery of a previously accepted request. The P0 [PostgreSQL checks](../mp-backend/internal/postgres/workflow_http_test.go) verify the original event after approval and another edit, clearing a field, removal of feed access and suppression of hidden-only changes. The P0 [TLS receiver checks](../mp-backend/internal/adapters/outbound/client_test.go) compare the exact request bytes, headers and signatures. P1 cases cover whole records, field selection independent of the trigger, trash and publication errors. Run [WorkflowNode.test.tsx](../mp-frontend/src/workspace/WorkflowNode.test.tsx) and the P1 HTTP scenarios in [workspace-workflows.spec.ts](../mp-frontend/e2e/workspace-workflows.spec.ts) for available modes, substitutions, saving and reopening.

Check restricted totals and drilldowns, date boundaries, concurrent admission to the last stage slot, transactional rollback, worker recovery, approval after permission changes and replay of a lost response. The outbound adapter uses a local TLS receiver. Run `go test -race -count=1 ./internal/adapters/outbound ./internal/core/integrations` for the complete delivery and signing checks.

For [About](architecture/NAVIGATION.md#entry-and-route-ownership), the P0 [client tests](../mp-frontend/src/ui/shell/AboutAction.test.tsx) distinguish release, local production and development builds. The [workspace session tests](../mp-frontend/e2e/workspace-session.spec.ts) exercise keyboard and mouse access, focus restoration, menu state and the project links at desktop and phone widths.

For task synchronization, run the P0 [Chromium cases](../mp-frontend/e2e/workspace-live-tasks.spec.ts) with controlled HTTP and live frames. Check duplicate delivery, pending input, revocation, reconnect and resume across cards, boards, lists, Gantt and both calendars. With disposable PostgreSQL and Redis, run `TestRecordGraphThroughBrowserAndPublicAPI/(live_task_workspace|private_task_comments)` for P0 coverage of public writes and authorized browser frames. P1 checks in `TestTaskPlanAtomicPreviewAndWorkspace`, `Activity.test.tsx` and `presentation.test.ts` cover read receipts, CRM links and stale replies.

For [workspace synchronization](architecture/CLIENT_RUNTIME.md#workspace-synchronization), run the P0 [Chromium scenarios](../mp-frontend/e2e/workspace-live-settings.spec.ts) with controlled HTTP and live responses. Check both tabs with open cards and lists, membership changes without a new schema, revoked permissions, sleep, reconnect, repeated notifications, conflicting input and delayed acknowledgements. The [directory cases](../mp-frontend/e2e/workspace-identity.spec.ts) exercise role drafts opened from the table and the card during a catalog replacement. Run `TestBrowserAdministratorPublishesDurableMetadata/(live_saved|theme_defaults|role_publishes|group_rights)` with disposable PostgreSQL and Redis for P0 checks of authorized HTTP writes, two accounts and live frames. P0 component checks in `preferences.test.tsx`, `Identity.test.tsx` and `layout-session.test.tsx` cover stale permissions, pending role changes and layout acknowledgements. P1 checks in `Builder.test.tsx`, `Appearance.test.tsx` and `presentation.test.ts` cover clean forms, retained feedback, journal resynchronization and access checks when the browser reports a reachable local CRM as offline.

The P0 [keyboard focus checks](../mp-frontend/e2e/field-layout.spec.ts) exercise Tab and Shift+Tab in both color schemes, including grouped inputs, choices and Monaco. The [personal focus scenario](../mp-frontend/e2e/workspace-session.spec.ts) checks that the retired preference leaves field styling unchanged.

The P0 [workspace session scenarios](../mp-frontend/e2e/workspace-session.spec.ts) cover both profile entry points, account changes and re-entry, administrator-only defaults, regional dates, time zone inheritance and reset across two profiles, review of simultaneous changes to the CRM time zone and the isolation of interface resets from notification choices. The P0 [preference autosave](architecture/PREFERENCES.md#preference-autosave) scenarios in the same suite delay initial reads and writes, interleave changes to both documents, compare settings in two tabs and retry after a lost response and HTTP 503. Measure label contrast on both appearance tab rows in all four application and preview scheme combinations. The P0 browser checks in `workspace-views.spec.ts`, `workspace.spec.ts` and `workspace-session.spec.ts` cover [link colors](architecture/CLIENT_RUNTIME.md#typography-and-sizing) in tables, lists, galleries, URL fields, colored relation tags and About. Run `Appearance.test.tsx` and `NotificationSettings.test.tsx` for theme preview, conflicts and device subscriptions. The `theme_defaults_and_personal_preferences` subtest of `TestBrowserAdministratorPublishesDurableMetadata` checks revisions and ownership through the Go API with disposable storage. In the same test, the P0 `CRM_and_personal_time_zones_across_sessions` subtest reads both layers for two accounts after logout and sign-in, verifies reset and rejects changes to the CRM default by an ordinary member.

For [currency choices](architecture/PREFERENCES.md#currency-choices) and [phone regions](architecture/PREFERENCES.md#phone-regions), the P1 Chromium scenarios in `workspace-session.spec.ts` and `builder-fields.spec.ts` check tags, inheritance, restricted menus and the full catalog. Run `RecordInput.test.tsx`, `Workflows.test.tsx` and `workspace-workflows.spec.ts` for manual entry. The P0 `workspace-views.spec.ts` scenarios check an excluded currency and a hidden phone region in the table and card across an unrelated write. Check the national default in inline editing and type and paste international numbers, including a shared calling code. With disposable PostgreSQL and Redis, run `TestRecordGraphThroughBrowserAndPublicAPI/(currency|phone)` and `TestLocaleChoicesDoNotRestrictImportsOrWorkflowWrites` for preserved values and valid writes beyond the manual lists. `TestFactoryValidatesFieldSettings/currency` checks the metadata format.

P0 [settings permissions](architecture/ACL.md#file-and-administration-permissions) checks cover inherited grants, explicit restrictions, copied roles and navigation without module grants. Run `Identity.test.tsx`, `Builder.test.tsx`, `workspace-identity.spec.ts` and `workspace-search.spec.ts`. For migration, independent subsections and rejected writes run `TestSettingsRoleUpgrade`, `TestNewSettingsSubsectionInherits`, `TestRestoreArchiveTaskFolderPermissions` and `TestBrowserAdministratorPublishesDurableMetadata/delegated_administrative_settings` with disposable storage.

For [standalone webhooks](architecture/GO_WEBHOOKS.md#standalone-rules), P0 `TestOutgoingRuleDelivery`, `TestOutgoingRuleEditing`, `TestOutgoingRechecksPublisher` and `TestOutgoingRuleUpgradeAndRollback` cover replay, coexistence with automation, encrypted request settings, activation, authorization and migration with disposable PostgreSQL. P0 `TestOutgoingDestinationQueues`, `TestOutgoingAddressSwitches`, `TestOutgoingHistoryPerDestination` and `TestOutgoingAdditionalPrivateSettings` cover slow or disabled recipients, queued and already claimed work, history limits and replacement of private values. `TestOutgoingPipelineTransitionOnce` compares the prepared test envelope with the actual delivery and verifies stage placeholders. `TestOutgoingRenamePreservesBothProbesAndBacklogs`, `TestOutgoingSchedule` and `TestOutgoingDateField` check renaming during recovery and before a due start. Check one and three existing webhook queues, preserved activation, schedules and repeated migration with `TestWebhookQueueUpgradeKeepsReleaseSettings`. In `TestBrowserRunsPagedImportAndExportWithCurrentRecordAccess`, a local TLS receiver holds one response until the browser API returns the saved row and reports the running delivery alongside the other address’s HTTP 503. The P0 Chromium editor scenarios create, edit, pause and delete a rule without a key, change recipients independently and verify separate histories on a narrow screen. The [disposable installation test](../mp-frontend/e2e/auth-live.spec.ts) checks body choices with direct requests disabled and saves and reopens an inactive rule while an approved origin is configured.

For [delivery recovery](architecture/GO_WEBHOOKS.md#delivery-recovery), run the P0 [PostgreSQL scenarios](../mp-backend/internal/postgres/outgoing_recovery_test.go) with a controlled clock and receiver. Check all nine probe times, stable delivery identity across a worker restart, independent recipients, a quota wait longer than one hour, paced recovery across two outages and an inaccessible record, a changed batch at the one-hour probe, a replaced address, administrator notifications and a fresh start after explicit recovery. Run `TestWorkflowDirectTransport` against the local TLS receiver for both retry headers, `TestCollaborationVisibilityAndDelivery` for record notifications, and `TestWebContract` and `TestCollaborationWebContract` for the browser API. The P0 [Chromium scenario](../mp-frontend/e2e/workspace-integrations.spec.ts) opens the webhook from the bell, restores the last disabled recipient, checks both histories on a narrow screen and hides recovery commands after access loss. The P1 `Personal.test.tsx` case verifies that the link does not load a record.

For [manual webhook delivery](architecture/GO_WEBHOOKS.md#named-actions), the P0 [PostgreSQL tests](../mp-backend/internal/postgres/outgoing_actions_test.go) check record scope, activation, global inputs and replay. `TestOutgoingActionRecovery` checks the launch receipt, saved inputs, delivery keys, retry counts and independent recipients across HTTP 503 and 429. The [selection action scenario](../mp-backend/internal/app/outgoing_integration_test.go) in `TestBrowserRunsPagedImportAndExportWithCurrentRecordAccess` runs the integration API against a controlled HTTPS receiver. It checks access, order and one delivery per row and enabled recipient. [Chromium scenarios](../mp-frontend/e2e/workspace-integrations.spec.ts) create a standalone action from the rule, select an existing action and launch a global command. The [isolated installation check](../mp-frontend/e2e/auth-live.spec.ts) binds a button to a disabled rule and confirms it remains unavailable without contacting a recipient.

For [webhook previews and tests](architecture/GO_WEBHOOKS.md#preview-and-test), run the P0 `TestOutgoingPreview`, `TestOutgoingExampleChanges`, `TestOutgoingExampleLeavesPendingDeliveries`, `TestOutgoingExampleDuringQuotaPause`, `TestOutgoingPipelineTransitionOnce` and `TestOutgoingRechecksPublisher` cases against disposable PostgreSQL. They check selection, visible history, stale versions, editor permissions, concurrency and unchanged queued deliveries. The [browser API fixture](../mp-backend/internal/app/outgoing_integration_test.go) in `TestBrowserRunsPagedImportAndExportWithCurrentRecordAccess` checks two disabled destinations at a controlled TLS receiver, private value reuse, stale edits, CSRF and response redaction. The P0 [Chromium scenario](../mp-frontend/e2e/workspace-integrations.spec.ts) checks preview before sending, separate results on narrow screens and invalidation after edits. The disposable installation checks preview after reopening a disabled rule without contacting an external service. The P1 `Integrations.test.tsx` scenario covers a schedule and HTTP 429.

For [automatic webhook triggers](architecture/GO_WEBHOOKS.md#automatic-triggers), P0 [PostgreSQL and browser API checks](../mp-backend/internal/postgres/outgoing_triggers_test.go) exercise overlapping conditions, original changes, field selection, writer and publisher permissions, card views and replay, record lifecycle, relationships, assignments, pipeline transitions and task events. They verify date replacement and cancellation, restoration, repeated schedules, lease loss and an expired one-time start. `TestOutgoingPendingOccurrenceKeepsOtherAddress` checks both timer sources when one recipient is disabled and enabled while a worker holds the due occurrence. `TestOutgoingFutureOccurrenceUsesCurrentRecipients` checks that one shared timer reaches both current recipients. The isolated request adapter never contacts the configured server. The P0 [Chromium editor scenario](../mp-frontend/e2e/workspace-integrations.spec.ts) checks tracked and outgoing fields, saved conditions, task choices and available bodies across trigger types. Run `TestWebContract` to check trigger options on the browser API.

The P0 [Integrations browser scenarios](../mp-frontend/e2e/workspace-integrations.spec.ts) cover delegated issuance, subscription management without directory access, and isolation of incoming and outgoing webhook permissions. The P1 search scenario finds an integration beyond the first page and restores each tab’s query. The P0 [System scenarios](../mp-frontend/e2e/workspace-storage.spec.ts) check direct links, authorized job commands and separation from other administration screens. Run `Integrations.test.tsx` and `Operations.test.tsx` for the corresponding dialogs. With the disposable database, verify current grants through `TestDelegatedSettingsMutationsPinPriorGrantsUntilCommit`, `TestRecordKeyStorageAndTransactionalAuthorization` and `TestWebhookEventDeliveryUsesLiveGrantsAndStableIDs`.

The P0 `TestInstallationApplication` cases in [the application group](#go-backend-checks) exercise mixed OAuth and limit edits, stale revisions, a file at the exact upload limit and one byte above, new session deadlines, daemon restart and reset. Check that proxy replacement uses the submitting route, a ban follows the forwarded IP, and restoring another prepared route still permits direct login. Run `internal/clientip` for login attribution. The P0 Chromium scenario in `workspace-storage.spec.ts` and `Operations.test.tsx` cover read-only paths, units, field diagnostics, correction and reset.

P0 [expression depth checks](../mp-backend/internal/postgres/expression_hops_test.go) exercise a saved view, its removal, a deletion condition and a Rollup member condition across recalculation of the startup limit on disposable PostgreSQL. Verify that a legacy creation setting preserves the saved depth and that an invalid catalog stops the scan. P0 `TestCandidateContextAllLinks` checks that the final link in `lines.item.order` raises the startup limit from two to three. `TestExpressionMaxHops` covers zero, a higher value and malformed input. The System browser scenario checks configured and effective values through a checked restart. P1 `Builder.test.tsx`, `Filter.test.tsx` and Chromium in `builder-fields.spec.ts` cover zero and one hop, restoring deep references, cyclic menus and selecting another level of a Lookup.

For [installation variables](ARCHITECTURE.md#installation-variables), the P0 checks in `internal/config`, `internal/api/web` and `tools/webopenapi` cover application inputs, exclusion of Compose controls from the catalog and accepted revision, override and reset without writing the source file, derived browser origins, redaction, validation, conflicting writes, recovery from a directory sync failure on first save, hot replacement and restart, key loss and the browser contract. With disposable PostgreSQL and Redis, run `TestInstallationOAuthAcrossRestart` and the `delegated_administrative_settings` subtest of `TestBrowserAdministratorPublishesDurableMetadata` in `internal/app`. Check readiness through the same administrator session after restarting services and verify that delegated users cannot edit settings. The P0 `TestInstallationRestart` cases exercise the real HTTP listener, workflow origin list, CLI status, session continuity, preflight failure, loss of a staged version, interruption during drain, Redis downtime and manual recovery after a second failure. The P0 `TestInstallationAddress` cases exercise a second loopback route with a shared cookie jar, administrator sign-in, a wrong Host or source, ordinary membership, an unchanged origin, a lost trial and daemon restarts before and after confirmation. For a browser round trip, prepare two loopback ports serving the same disposable installation with the original public Host preserved. Change `HTTP_TRUSTED_ORIGIN` in System, compare the waiting revision with `mpcrm status`, follow the link, sign in and check the accepted revision. Reset the address and repeat with both cookies present. The P0 `TestInstallationConnection` cases cover individual password changes, rejected credentials, a prepared second database, the initiating administrator’s session, a changed session guard during drain and operator commands after switching. Check external source refusal with `python3 -B -m unittest deploy.tests.go_backup`. Run `go test -race -count=1 -run 'TestInstallation|TestMaintenance|TestShutdown' ./internal/app` with the same isolated services.

The P0 [System scenarios](../mp-frontend/e2e/workspace-storage.spec.ts) and `Operations.test.tsx` check the two-column variable table, raw values, read-only inputs and password placeholders. Verify search, access changes, failed edits, review of concurrent changes, replacement, reset, lost responses, automatic rollback feedback and exactly one refresh after restart. Exercise a personal socket close and proxy 502 before the save response, then verify that 401, 403 and explicit session revocation still close the editor. The [disposable installation sign-in](../mp-frontend/e2e/auth-live.spec.ts) checks the database user, password presence, an unset workflow input, refusal of incorrect service passwords and absence of host deployment controls, then sets and resets synthetic Google and Yandex OAuth credentials and checks the workflow list and application limits after replacement and reset only when the installation supplies its record marker.

For [browser settings](architecture/PREFERENCES.md#browser-theme-in-go), use disposable PostgreSQL and Redis with `go test -race -count=1 ./internal/api/web ./internal/app ./internal/postgres ./internal/redis ./tools/webopenapi` from `mp-backend`. Cover the two-account browser workflow, lost-update protection, format changes, cache separation, corruption and revocation of the live administrator grant.

When changing [object indexes](architecture/GO_METADATA.md#object-indexes), exercise metadata publication and replay, storage verification, filtering, matching and both scoped record schemas with the [Go database fixtures](../mp-backend/README.md). Check query plans with selective values as well as result semantics for null and inaccessible fields.

To measure overlapping [unique keys](architecture/GO_METADATA.md#composite-uniqueness-in-go) against the disposable PostgreSQL cluster, run `MPCRM_TEST_UNIQUE_SETS=1 go test -count=1 -v -run '^TestUniqueSetMatrix$' ./internal/postgres`. Compare preview statements, latency, index size and import throughput on the same host. The fixture varies the number and width of integer keys with a fixed input width. Text values can have a different storage cost.

For Go queues and bulk jobs, run `go test -race -count=1 ./internal/core/jobs/... ./internal/postgres ./internal/api/web ./internal/app ./internal/core/storage/...` from `mp-backend`. Set `MPCRM_TEST_METADATA_DATABASE_URL` to a disposable PostgreSQL cluster to exercise concurrent claims, recovery, scheduling and real record permissions.

For Go file storage, run `go test -race -count=1 ./internal/core/storage/... ./internal/adapters/storage ./internal/api/v1 ./internal/api/web` from `mp-backend`. Set `MPCRM_TEST_METADATA_DATABASE_URL` to a disposable PostgreSQL cluster and include `./internal/postgres ./internal/app` to exercise encrypted credentials, repair leases, role boundaries and HTTP transfer to real directories. Set `MPCRM_TEST_DRAFT_REDIS_URL` as well and run `go test -race -count=1 -run "StorageAdministrator|AttachmentTree|AttachmentPlacement|UploadCleanup|RecordBlobKey|RepairFromRenamedRecordDirectory|CopyPlacement|RenderImage" ./internal/app ./internal/postgres ./internal/core/storage` for binding on both transports, live and discarded drafts, comments, crop, profiles, attachment tree permissions and query counts, interrupted moves, duplicate titles, provider marker conflicts, CRM and manual renames, single-destination recovery and cleanup. The adapter tests can run against a local protocol fixture when rclone is installed. No live cloud account is required.

The P0 [storage catalog scenarios](../mp-frontend/e2e/workspace-storage.spec.ts) cover read-only checks, revoked grants, independent same-name accounts and retry after credential replacement. Verify that only **System → Storage** lists the built-in disk and local folders and offers **Add local folder** to editors. Check that **Integrations → Storage** lists only external connections. Both local and external destinations must remain selectable for [primary and replica assignments](architecture/GO_STORAGE.md#assigning-destinations). Test a change to just one purpose, including same-name destinations, catalog reload, saving or canceling a new connection, and a concurrent assignment change. `Operations.test.tsx` covers a destination mismatch and a removed replica during selection. In `internal/app`, `TestStorageAdministratorAndScopedTransfers` uses a controlled WebDAV account with private local bytes and real configuration rules. With disposable PostgreSQL and Redis, check an unused connection, revoke access after upload, reject a different destination, replace credentials and read the previous file through v1. Verify both copies of a new upload after reassignment and read an older upload through its original replica with the former primary damaged.

P0 [storage provider sign-in](architecture/GO_STORAGE.md#storage-provider-sign-in) checks use only controlled OAuth and Drive responses. Run the Google Drive scenarios in `workspace-storage.spec.ts` and `Operations.test.tsx` for the service account fallback, full-access warning before sign-in and replacement, cancellation before and during consent, return to a pending assignment, shared locations, read-only folders, duplicate names and explicit save. On the disposable installation, `auth-live.spec.ts` checks the completed provider list before and after reset, cancels the Google warning without starting authorization and verifies that service account setup remains available. With rclone installed, run `go test -race -count=1 -run 'TestGoogle' ./internal/adapters/storage` from `mp-backend`. Check refusal of partial grants, My Drive root resolution, shared folder and drive pagination, exact parent and write capabilities, and transfers limited to the selected folder under both full and earlier limited grants. In Go, run `TestStorageOAuthSessionReturnAndExplicitSave` in `internal/api/web` and `TestStorageAndJobDocumentsExposePublicWireTypes` in `tools/webopenapi` for session binding, permission loss, one-time state, redaction and request schemas. With disposable PostgreSQL and rclone, run `TestStorageOAuthUpgradePreservesEarlierConnections` and `TestGoogleDriveAccountsAcrossRestartAndRevocation` in `internal/core/storage/postgres` for migration, separate accounts, offline renewal and recovery without changing the destination.

For Yandex Disk, the P0 scenarios in `workspace-storage.spec.ts` check reader permissions, sign-in, nested folders, revocation, replacement and earlier manual tokens. The disposable installation in `auth-live.spec.ts` enables the Yandex client, returns from a controlled consent cancellation and resets the client. Run `TestInstallationOAuthAcrossRestart` in `internal/app` with isolated PostgreSQL and Redis. With disposable PostgreSQL, run `TestYandexDiskAccountsAcrossRestartAndRevocation` in `internal/core/storage/postgres` to verify writes to two accounts, an independent replica during revocation and recovery of an earlier file. The `Yandex` tests in `internal/adapters/storage` cover the provider protocol, grants, account and folder checks. No test requires a cloud account.

With `rclone` on PATH, the adapter tests use local protocol fixtures for S3, WebDAV and the Google service-account and browser OAuth exchanges and Drive transfers. Yandex tests exercise the OAuth header, signed data transfers and verification of the account on credential rotation. To check a separate S3 implementation, set `MPCRM_TEST_S3_ENDPOINT` (HTTPS), `MPCRM_TEST_S3_BUCKET`, `MPCRM_TEST_S3_KEY` and `MPCRM_TEST_S3_SECRET`, optionally `MPCRM_TEST_S3_REGION` and `MPCRM_TEST_S3_CA` (PEM file). Run `go test -race -v -count=1 -run '^TestS3CompatibleServerRoundTrip$' ./internal/adapters/storage`. Use a disposable bucket with authenticated access. This check writes uniquely named test objects for all three purposes and expects an invalid signature to fail. Dispose of the bucket and its contents with the fixture.

For [protected fields](architecture/ACL.md#protected-field-values), run the following in `mp-backend` with disposable PostgreSQL and Redis. Check role upgrades, direct and group membership, delegated metadata editing, grants on compound fields, independent outputs, file uploads, API discovery and retries after a permission change.

```bash
go test -race -count=1 -p 4 -run 'Protected|FactoryGeneral|FactoryRoleUpgrade|EditorSchemaProjectionCost|RecordGraphThroughBrowserAndPublicAPI|BrowserAdministratorPublishesDurableMetadata|DelegatedSettings|SchemaPlan|WebContract' ./internal/core/metadata/... ./internal/postgres ./internal/api/web ./internal/app ./tools/webopenapi ./resources
```

Two short concurrent read checks run in the ordinary Go suites. Both use a shared start signal and compare the actual results for each caller. Neither depends on a throughput threshold or on which goroutine finishes first.

* The [projection unit test](../mp-backend/internal/core/records/projection_test.go) uses one catalog and projector for four readers. Ownership controls the two amount attributes and an independent role grant controls the protected reference. Run `go test -race -count=1 -run '^TestConcurrentRowProjectionsRespectCallerAndOwnership$' ./internal/core/records` without services.
* The [repository integration test](../mp-backend/internal/postgres/protected_fields_test.go) issues six concurrent queries across two objects and three users. Sales and Finance switch between full and group-only access across objects. The auditor can see both rows without the protected field. Compare exact record IDs, values, page length, cursor and total. Run `go test -race -count=1 -run '^TestConcurrentQueriesIsolateProtectedFieldsByUserAndObject$' ./internal/postgres` with the disposable database. CI assigns this test to a PostgreSQL shard.

For the browser editor, task plans, resources and file exchange, use the same disposable services. Run the following in `mp-backend`.

```bash
go test -race -count=1 -run 'Editor|DynamicRule|Task|Resource|Availability|Sheet|Import|Native|Manifest|RelationRows|ACLTransfer|ACLRejects|Convert|RecordGraphThroughBrowserAndPublicAPI|WebContract' ./internal/core/{tasks,planning,transfer,jobs/bulk} ./internal/postgres ./internal/api/... ./internal/app ./tools/webopenapi
```

For [assignee synchronization](architecture/GO_RESOURCES.md#synchronizing-the-task-assignee), the P0 [PostgreSQL tests](../mp-backend/internal/postgres/booking_assignee_test.go) check role selection, conflicts across roles, manual release, access loss, preservation of other allocations, disabled synchronization and replay. P0 Chromium cases cover cancellation and confirmation on the [task card](../mp-frontend/e2e/workspace-tasks.spec.ts) and automatic selection of a single performer in the [booking dialog](../mp-frontend/e2e/workspace-calendar-resources.spec.ts). P1 component and command tests cover the role picker, opt-out and serialized field writes in `Tasks.test.tsx`, `TaskResources.test.tsx`, `booking-model.test.ts` and `records.test.ts`.

For booking changes, P0 `TestResourceHTTP` and `TestBookingAccess` cover status codes, rollback and excluding only an editable reservation. In `workspace-calendar-resources.spec.ts` check Calendar and Timeline details, release confirmation, a common shift for different allocation windows and comparison with newer booking, task and resource versions. When a resource request fails, check that the warning, allocation quantities and draft remain visible. Retry and verify that the current version and capacity replace the warning. P1 `Calendar.test.tsx` checks release retries and closed tasks.

For [board booking rules](architecture/GO_RESOURCES.md#task-consistency), the P0 PostgreSQL checks are `TestResourceHTTP`, `TestTaskBoardReservationScope`, `TestTaskBoardBookingUpgrade`, `TestTaskResourceBacklogSources`, `TestResourceCalendarAndBacklog`, `TestTaskResourceDurationOnlySection`, `TestWorkflowTaskBooking` and `TestTaskRecurrenceWithRequiredResource`. Check manual and automatic boards, unassigned tasks, incompatible moves, requested dates without occupancy and rollback on a failed reservation or replacement. P0 automatic booking checks include `TestTaskAutomaticBooking`, `TestTaskAutomaticBookingConflict`, `TestTaskAutomaticBookingPlan`, `TestTaskAutomaticBookingBacklogChoice`, `TestTaskAutomaticBookingRecordAPI` and `TestDraftTaskBookingBacklogReplay`. Verify a full set or zero allocations, retrying with desired dates, unchanged old bookings and idempotent delivery. The P0 automatic booking cases in `workspace-tasks.spec.ts` cover quick creation, card edits and board moves. P0 checks for the booking backlog cover conflict recovery in `Calendar.test.tsx` and `Tasks.test.tsx` and dragging, cancellation, access restrictions and confirmation in `workspace-calendar-resources.spec.ts`. P1 checks cover card visibility and resource choices in `CardLayout.test.tsx`, `TaskResources.test.tsx`, `workspace-tasks.spec.ts`, `workspace-calendar-resources.spec.ts` and `workspace-workflows.spec.ts`.

For [portable configuration](architecture/RECORD_EXCHANGE.md#portable-configuration), run the P1 HTTP test `TestNativeCatalogRoundTrip` with and without catalog keys and translations. Verify safe paths and codes for malformed properties, incompatible fields and invalid selections in `TestNativeTransferDiagnostics`, `TestNativeTransferObjectDiagnostics` and `TestNativePackageSelectionIssues`. Use `Builder.test.tsx` for component checks and `workspace-builder-board.spec.ts` for the browser round trip across Export and Import. In both locales check an unchanged linked package, keeping existing settings on all three objects, localized corrections for rejected properties and reopening the valid file. Check file recognition with misleading names, rejected input after a preview, confirmation cancellation and receipt display. Use `workspace-backup.spec.ts` to check access through every direct link. Keep CSV and XLSX in the list exchange scenarios in `workspace-views.spec.ts` and `Exchange.test.tsx`.

For [Operation history](architecture/RECORD_EXCHANGE.md#operation-history), P0 checks cover owner isolation and current grants in `TestTransferHistoryUsesLiveOwner`, `TestBrowserAdministratorPublishesDurableMetadata` and `workspace-backup.spec.ts`. Verify migration and the journal identity in `TestVerifyCatalogDetectsMissingAndDamagedStorage`, then verify full restore receipts after restart in `TestRestoreArchiveAtomic`. The P1 browser checks in `workspace-builder-board.spec.ts` and `workspace-backup.spec.ts` cover JSON export and import, a pending ZIP command, an explained failure, local search and reopening. Check editor reads in `Builder.test.tsx` and the browser API schema in `TestWebContractNativeTransfer`.

Run the P0 [selective transfer scenarios](../mp-backend/internal/app/native_transfer_integration_test.go) with isolated PostgreSQL and Redis. `TestTransferPartialRoles` and `TestTransferRoleReferences` exercise distinct role UUIDs, effective API access, create, merge, skip and simultaneous links. `TestTransferObjectSettings`, `TestTransferCatalogIdentity`, `TestTransferScopedDecisions` and `TestTransferRecordDecisions` cover related objects, presentation, publication, choice lists, inheritance, concurrent writes and repeat application. Check ambiguous role selections with `TestNativeRoleSelectionNeverWidensInvalidScope` and the browser contract with `TestWebContractNativeTransfer`.

The P0 [encrypted system tests](../mp-backend/internal/app/system_transfer_integration_test.go) use two isolated installations. Run `go test -count=1 -run '^TestSystemTransfer' ./internal/app` in `mp-backend`. Check password and compatibility failures, late changes, retained values, session revocation, fresh login, access, discussion attachments, field-level file retention, personal settings, saved views, mixed calculations, archived columns, retired names, unavailable storage and webhook secrets. The P0 [Chromium tests](../mp-frontend/e2e/transfer.spec.ts) cover role scope, translations, optional conflict review, cancellation and confirmation. Browser fixtures complement the real HTTP scenarios.

With disposable PostgreSQL and Redis, run the P0 `legacy_import`, `native_transfer` and `catalog_round_trip` subtests of [`TestConfigurationTransferThroughBrowser`](../mp-backend/internal/app/native_transfer_integration_test.go) in `internal/app`. Check omitted and empty translated names with P0 `TestNativeCatalogSelection`, then repeat preview and apply before adding another field that shares the list. Check both preview modes for three linked definitions and compare the exported catalog keys and translations after applying and exporting again. Check the HTTP round trip, private aggregate receipts after a fresh login, stale confirmations, definition conflicts and reordered references after duplicate resolution. Compare duplicate suggestions before publication with the normal database search. [Exercise creation defaults](../mp-backend/internal/postgres/native_transfer_test.go) for omitted fields, explicit values and explicit nulls. Check both stored matches and package peers, including unique keys and a match appearing between preview and write. Repeating an import of a composite key must preserve its destination identity.

`TestEditorSchemaProjectionCost` compares full, narrow and conditional schema reads on an object with 300 custom fields. Adding 100 inaccessible protected fields to the requested selection must leave the response size unchanged without increasing the SQL count. Run it with `-v` without race instrumentation to inspect payload sizes, SQL counts and timings. Keep access checks active for every request. The synthetic ZIP in `internal/app/testdata` was generated by the v1 configuration writer. Exercise it with the browser session, a stale confirmation and a damaged member. Task and resource fixtures cover restart and competing attempts to reserve the remaining capacity.

## Wide record query measurements in Go

From `mp-backend`, point `MPCRM_TEST_METADATA_DATABASE_URL` at a disposable PostgreSQL cluster whose test role can create databases. Run this opt-in performance test separately from other suites. A loopback HTTP test server, a read-only API key and a database per shape are created and cleaned up by the test. No CRM instance or Redis is required.

```bash
MPCRM_TEST_WIDE_QUERIES=1 go test -count=1 -v ./internal/postgres -run '^TestWideQueryMatrix$'
```

The P1 performance case `-run '^TestWideOrderQuery$'` uses the same environment to create 22,500 orders and clients. It checks the first two pages and a point read against independently calculated IDs, values, ordering and total counts under four access policies. Compare the observed pgx statement counts, assignment and permission costs, generation and PostgreSQL plans. Each execution measurement starts a fresh database session, then reports the first execution and the median of five further executions in milliseconds. Shared buffers can remain warm. The catalog read includes role keys and the compiler measurement includes the record model. Plans and timings are diagnostic.

For [permission edits](architecture/ACL.md#managing-a-policy), use `-run '^TestObjectACL(PublicationCost|ManagerCost)$'` with the same environment. Both cases alternate one field grant on a 300-field object. The first includes a full candidate compilation, database acceptance and activation, followed by untimed reads as an ordinary user. The second runs the browser publisher with real source files and recovery journal, excluding HTTP. Both enforce a SQL budget on every normal run. The environment flag increases each sample from two to twenty edits. Reported allocation is the process-wide increase in Go's total allocated bytes per edit, including temporary objects.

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

## Profiling Go record edits

From `mp-backend/`, capture CPU samples and heap allocations for the [record decoder](../mp-backend/internal/core/records/wide_bench_test.go) with the standard Go profiler. Keep the binary and profiles together outside the checkout.

```bash
profiles=$(mktemp -d)
go test -run '^$' -bench '^BenchmarkWideRecord$/^Patch$/^100$' -benchmem \
  -cpuprofile="$profiles/cpu.pprof" -memprofile="$profiles/memory.pprof" \
  -o "$profiles/records.test" ./internal/core/records
go tool pprof -top "$profiles/records.test" "$profiles/cpu.pprof"
go tool pprof -top -alloc_space "$profiles/records.test" "$profiles/memory.pprof"
```

This exercises decoding one changed integer on a 100-field object. The heap profile includes setup. `alloc_space` estimates cumulative allocations, while `inuse_space` estimates memory still live at collection. Use the container benchmark below for the full HTTP and database path. The Go daemon exposes no profiling HTTP listener.

### Concurrent edits and lost responses

P0 checks in `TestRecordConflictAcrossSessions`, `TestBrowserPatchReceiptAfterRevocation` and `TestBookingAssigneeReplacement` use disposable PostgreSQL and Redis. Exercise authorized version conflicts in two sessions, replay after access loss and a single reservation change. Check the action receipt in `TestRecordGraphThroughBrowserAndPublicAPI`. For the browser side, run `record-live.spec.ts`, `workspace-card-leave.spec.ts`, `workspace-views.spec.ts` and the related table scenarios in `workspace.spec.ts`. Verify retained drafts on cancel, compound values, a stale response before the socket update and both orders of revocation and minimal confirmation. In `Actions.test.tsx` and `records.test.ts`, check exact bodies and keys after response loss, explicit refusal and a second change during review. The P0 list launch cases in `RecordList.test.tsx` cover a lost reply followed by a catalog refresh, denial of the receipt and restored permissions. Check both direct and form launches and isolation across sessions.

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

### Concurrent users on different tables

Run `bash scripts/ci/test-go-production.sh "$image" --benchmark --mixed` with the same local image. This replaces the two projection series with a mixed series. Its default steps are 3, 6, 12, 24 and 96 simultaneous requests followed by 3 for recovery. Custom levels must start at 3 or higher. Use multiples of three to balance roles.

Each ordinary account belongs to one profile for the whole run. Each client rotates through `BenchClient` (10 fields), `BenchInvoice` (30) and `BenchOrder` (100) with staggered starting points. Every table has its own records, 20% relation fields, calculations, a protected `reference` and links to the same pool of contacts and offices. These synthetic schemas exercise access and projection. The `--rows` count applies to **each** table. The authenticated clients all omit `fields` and use the same set of filters, sort order and related paths. Each grant limits the projection to business fields, so the role and group membership decide what the server actually returns.

| Profile | Read scope | Expected page |
| --- | --- | --- |
| `team` | Group | Skip every tenth record. Omit `reference`. |
| `audit` | All | Include records without a group. Omit `reference`. |
| `full` | All plus protected field access | Include records without a group and their protected values. |

The probe verifies the exact authorized keys, ranks, protected reference when granted, calculated values and related fields before timing. Each table, profile and filter has a separate reference page. During the run each response must match its corresponding page excluding the continuation token. The second console table shows p95 by object and role across all stages. A missing combination fails the run. The stage JSON `breakdown` shows successful pages per second, latency percentiles, errors and body size for each object and role. CPU and memory describe the shared services over the full interval. Compare mixed stages with each other at the same concurrency and data scale.

### Concurrent updates

Run `bash scripts/ci/test-go-production.sh "$image" --benchmark --writes`. This uses the same three objects, account profiles, concurrency levels and recovery stage as the mixed read workload. It times versioned PATCH requests to existing records. Creation is confined to setup.

Each client rotates through all three tables, updating a separate row in each. It increments `rank` and checks the recomputed `amount`. Only `full` can also update the protected `reference`. Each response must contain the expected ID, the next version and exactly the permitted values. After all stages the script reads every target with full access to confirm the final versions and contents, including previously hidden values.

Before and after timing, three users submit different edits to one shared version on each table. Exactly one PATCH must succeed and the other two must return `409 record_version_conflict`. Each user reads back the winning change with their own permissions. The verification reads and intentional conflicts are outside the measured workload. A [short PostgreSQL test](../mp-backend/internal/postgres/record_conflicts_test.go) checks the single-commit rule for a restricted integration racing an administrator in regular CI.

During timed updates a `409 record_conflict` counts as a failed operation. The client continues with the next table and retains the rolled-back version. Other unexpected responses or an uncertain write outcome stop that client and abort the run after the stage. Any timed error fails the check. Compare throughput and recovery on the same host. An unchanged throughput with rising p95 indicates saturation under this workload.

The [independent update test](../mp-backend/internal/postgres/history_test.go) keeps one edit open while a second transaction updates another row and commits. Both edits must commit on the first attempt and publish the correct versions in commit order. Run `go test -race -count=1 -run '^TestRecordHistoryIndependentUpdatesCommitWithoutRetry$' ./internal/postgres` from `mp-backend` with the disposable PostgreSQL fixture.

### Read the results

The script prints installation progress, JSON lines and a summary table with one row per active stage. The table shows CPU and peak memory for the three services together. Use the JSON lines for individual services and idle periods. The first object identifies the image version, host logical CPU count, per-container limits and workload. Each following object describes one stage. With Bash, enable `set -o pipefail` when piping output so a failing benchmark remains visible to the caller.

| Metric | Interpretation |
| --- | --- |
| `requests`, `errors`, `ok_rps` | Attempts, failure counts by kind and successful pages or updates divided by actual elapsed seconds including final completions. A slow response delays that client's next request. This closed workload cannot predict how far a queue would grow with a fixed external arrival rate. |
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

Classify each test by its type, criticality and the system mechanisms it covers.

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

The following areas require critical checks.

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

Cover the following behaviors where applicable.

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

The Go and React suites cover the application. Python tests cover the installer, Go backup tools and table benchmark. The [test planner](../scripts/ci/test-model.mjs) checks the entire repository for unregistered tests.

Tests must be readable, maintainable, and sufficiently clear to explain the scenario being verified.

Go tests live in `*_test.go` files alongside the package under test. From `mp-backend/`, use `go list ./...` for the package inventory and `go test -list '^(Test|Example|Fuzz)' ./internal/postgres` to inspect the top-level entries in one package. The [runner](../scripts/ci/test-go.sh) discovers packages for `core` and test names for `postgres`. The `application` group explicitly runs `./cmd` and `./internal/app`. Check the runner when changing package boundaries or the required fixtures. Criticality is a coverage requirement. The planner selects jobs by paths and packages and does not infer a P0 classification for each test.

Shared fixtures, data factories, and supporting mechanisms should be reused when they have equivalent responsibilities and do not conceal important test conditions.

Avoid unnecessary test infrastructure abstractions that make scenarios harder to understand or failures harder to diagnose.

## Creating and Maintaining Tests

Before creating a new test, examine the existing coverage of the relevant behavior.

Prefer updating or extending existing tests when doing so provides adequate verification without introducing duplication.

Create new tests in the following circumstances.

- Previously unavailable functionality is implemented.
- An existing contract or expected behavior changes.
- Insufficient coverage of a significant scenario is identified.
- A defect is fixed whose recurrence would not be detected by existing tests.

When fixing a defect, reproduce it with an existing or new test before implementing the fix whenever possible. The test should detect the original defect and confirm its resolution.

Tests should verify observable behavior and established contracts rather than incidental implementation details.

For test-driven work, identify the observable behavior and where to exercise it when agreeing on the scenario. Reuse these decisions from the specification or ticket. Start with one failing example and implement enough to make it pass before adding the next example. Review the resulting design and coverage together.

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

Use the following inputs to determine the affected areas.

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

The [planner](../scripts/ci/test-selection.mjs) selects the applicable checks. Run `node scripts/ci/check.mjs preflight local origin/main --plan-only` to see the file selection without provisioning services. `--expand` includes the full applicable inventory. `node scripts/ci/test-selection.mjs --inventory` lists the active entries. Unsupported test entry points fail planning. An unavailable comparison or unmapped change expands the plan.

In hosted CI, changes to the client and the local FullCalendar Gantt workspace require TypeScript, Vitest, Vite and Chromium fixtures. Go changes also select these consumers, the six [Go groups](#go-backend-checks) and production checks. The production group verifies SPA routing, compiled assets, first registration, login and logout, then exercises the Go restart and restore checks. A release verifies the exact image digest and the extracted deployment archive.

The [planner](../scripts/ci/check-parts.mjs) assigns each browser fixture file to one of up to six hosted runners, starting with the longest file and choosing the lightest runner each time. The [fixture driver](../scripts/ci/browser-fixtures.mjs) runs two Playwright workers per isolated Vite server. This bounds concurrent page loads even on hosts with many cores. With `--fully-parallel` the workers can share cases from a large file. Keep each case independent. `auth-live.spec.ts` runs separately against the assembled application. [Browser evidence](../scripts/ci/browser-results.mjs) must contain every selected file, with zero skipped, failed or flaky tests.

Refresh [browser weights](../scripts/ci/browser-weights.json) after substantial fixture changes. For each file, sum individual test durations in milliseconds from successful hosted `browser-results.json` reports, including nested suites. Use the repository-relative path as the key. New files use the median estimate until measured.

To reproduce the repository checks locally after `pnpm setup:dev`, use `node scripts/ci/check.mjs suite ci`. It covers formatting, workflow contracts, release archive extraction, Compose configuration, backup and benchmark helper tests. The archive and [wizard tests](../deploy/tests/installer.py) use `docker compose config` without starting services. The [lifecycle test](../scripts/ci/lifecycle.mjs) verifies automatic initialization on an empty database, successful installer exit, no repeated migration after a cold restart and preservation of manual maintenance. The [release workflow](../.github/workflows/ci.yml) additionally starts an empty installation from the unpacked files and checks that the session, record and draft survive a cold restart. The separate [upgrade drill](RELEASING.md#application-image-and-deployment-archive) checks the [supported upgrade and recovery paths](#installation-upgrades-and-recovery) from each published source installation.

### Preflight before a pull request

Before opening a pull request, fetch the current target branch and run focused checks for the modified mechanisms, affected consumers and regression scenarios. Include applicable formatting, linting and type checks.

The complete preflight normally runs in hosted CI. For local checks, compare the proposed change against the target, run `git diff --check` and select the applicable [Go jobs](#go-backend-checks) or [React checks](#user-interface-testing). For documentation run `node scripts/ci/check-docs.mjs` from the repository root with Node.js as specified in the [development guide](DEVELOPMENT.md#development-environment). Check heading anchors, examples and command behavior against their sources separately. The script checks local file links in tracked documentation and new Markdown files.

## Local Development Checks

After each logically complete change, run the smallest set of local checks that exercises the affected behavior and its consumers. Select individual cases by name or file. For a UI change, include a [running browser check](#interaction-checks). Expand coverage when a change crosses additional boundaries, results are inconclusive or a required procedure calls for it. A commit or push alone does not require repeating checks on unchanged code.

Regular development checks cover the following areas.

- Modified mechanisms and contracts.
- Directly affected consumers.
- Relevant regression scenarios.
- Applicable type checking, static analysis, formatting, and architectural constraints.

When modifying shared mechanisms, expand the scope of verification to account for their use by other subsystems.

At the end of implementation, cover the full scope of the change and its affected consumers. A skill's final test pass uses this same selection. Run the entire project locally only when necessary or required by these procedures. [Hosted checks](#pull-request-checks) run the suites selected for the proposed merge.

Documentation-only changes that do not affect application execution require checks for documentation accuracy and consistency rather than mandatory functional testing.

## Pull Request Checks

Automatic CI runs only on `pull_request` events targeting `main` or `develop`. The [validation workflow](../.github/workflows/pull-request.yml) checks the proposed merge when the pull request opens, reopens or receives new commits (`synchronize`). This includes drafts. A standalone `push` starts no workflow. Changing labels or marking a draft ready does not start a run.

The [Go preview](../.github/workflows/go-backend.yml) also filters by changed paths. The [shared check suites](../.github/workflows/check-suites.yml) run when another workflow calls them. [Release validation](../.github/workflows/ci.yml), [publication](../.github/workflows/publish-release.yml) and [development image builds](../.github/workflows/build-development.yml) require an explicit manual dispatch.

Maintainers configure branch protection and review rules on the hosting service. Require `Required pull request checks` for both target branches. It verifies the merge direction and the result of the selected suites, including plans that omit runtime checks. To expand the plan for one pull request, assign the `ci:full` label before a validation event. Verify the applicable checks for the proposed merge revision.

The required checks depend on the target branch and the nature of the changes.

### Pull Requests into develop

The `develop` branch is intended for integration testing of functionality under development.

Mandatory checks must verify the correctness of affected behavior and the compatibility of changes with other mechanisms and functionality present in the integration branch.

Checks must account for the proposed merge result rather than only the isolated state of the working branch.

The unfinished nature of experimental functionality is not, by itself, grounds for weakening established security, data integrity, or other applicable requirements.

### Pull Requests into main

Changes accepted into `main` must meet stable operation requirements regardless of the results of their verification in `develop`.

In addition to the affected behavior, verify these conditions.

- Compatibility with the current stable branch.
- Compliance with affected architectural and public contracts.
- Absence of regressions in related critical mechanisms.
- Basic application functionality when changes affect its execution.
- Correctness of applicable migrations and changes to operational mechanisms.

When breaking changes are introduced, verify the intended transition paths to the new implementation.

Checks must cover the proposed merge result against the current target branch.

Successful pull request checks do not replace mandatory release testing.

## User Interface Testing

Use the [React development environment](DEVELOPMENT.md#react-development) in `mp-frontend/`. For a local iteration, select the relevant Vitest and Playwright cases. These examples exercise table pagination and keyboard opening.

```sh
pnpm test src/ui/records/RecordTable.test.tsx -t 'pages after sorting'
pnpm test:e2e e2e/record-live.spec.ts -g 'opens rows by keyboard'
```

The following commands cover the full frontend when that scope is required. The root `pnpm typecheck` runs Go vet and TypeScript. The [test runner](../scripts/ci/check.mjs) also builds React and verifies test reports. Run the Playwright install step when setting up Chromium or updating Playwright.

```sh
pnpm typecheck
pnpm test
pnpm build
pnpm exec playwright install --with-deps chromium
pnpm test:e2e
```

### React checks

[TypeScript](../mp-frontend/tsconfig.json) checks the source, stories, browser fixtures and configuration. [Vitest](../mp-frontend/vitest.config.ts) discovers `src/**/*.test.{ts,tsx}` and runs in Happy DOM. For focused checks, pass the affected files to the corresponding command. The [frontend test guide](../mp-frontend/README.md#checks) maps browser scenarios to the components they exercise.

[Playwright](../mp-frontend/playwright.config.ts) runs Chromium. Choose the target before interpreting the result.

P1 [rich text interactions](../mp-frontend/e2e/rich-text.spec.ts) cover draft edits, moving blocks, tables, code, clipboard round trips in both themes, failed uploads and browser-only video embeds. Run the P1 [editor components](../mp-frontend/src/ui/RichTextControl.test.tsx) for trailing empty spreadsheet cells and the escaped JSON size limit, the fixed description case in `workspace.spec.ts`, `go test ./internal/core/document` and the PostgreSQL cases `TestDocumentHistory` and `TestSearchDocumentsUpgradeAndRestore`. For P0 attachment authorization and transfer run `TestPortableDocument` in `./internal/core/transfer` for selective packages and legacy ZIP documents and `TestStorageAdministratorAndScopedTransfers` and `TestSystemTransferAttachments` in `./internal/app` with isolated services. Check playback, seeking and reload with actual uploaded files on an authenticated task and record.

| Target | Coverage |
| --- | --- |
| `PLAYWRIGHT_BASE_URL` unset | Playwright starts Vite at `http://127.0.0.1:4173`. Leave this port free. The local fixtures exercise controls, CRM fields, editors, record views, feedback and the workspace without a running Storybook or Go server. |
| `PLAYWRIGHT_BASE_URL` set to the existing Caddy URL | Playwright uses the running application. The development image [excludes the fixture entries](../mp-frontend/.dockerignore), so isolated component scenarios skip this mode. Navigation tests still use [controlled IAM responses](../mp-frontend/e2e/iam.ts) in both modes. |
| Live sign-in | The real session test requires `PLAYWRIGHT_BASE_URL=http://localhost:<port>` and the login and password of an existing test account in `MPCRM_E2E_LOGIN` and `MPCRM_E2E_PASSWORD`. It skips when these conditions are unmet. Keep credentials out of tracked files. |

For example, these checks exercise [live records](architecture/CLIENT_RUNTIME.md#live-records-in-react) with `PLAYWRIGHT_BASE_URL` unset.

```sh
pnpm test src/record-live.test.ts src/records.test.ts src/relations.test.ts src/ui/records/RecordTable.test.tsx
pnpm test:e2e e2e/record-live.spec.ts e2e/field-edit.spec.ts e2e/relation-clear.spec.ts
```

Use [Storybook](DEVELOPMENT.md#ux-prototypes) as an optional component reference. Write tests for the components and their application consumers. Do not add tests for stories or require a catalog build to verify a UX change. For example, the [Gantt browser test](../mp-frontend/e2e/workspace-calendar-gantt.spec.ts) exercises a task move in the CRM workspace with controlled API responses.

The isolated installation check supplies `MPCRM_E2E_RECORD_MARKER` for the record created before restart. The [P0 session scenario](../mp-frontend/e2e/auth-live.spec.ts) verifies that About shows the release version from the root manifest. A separate P0 workspace scenario signs in, opens the marked card and reloads it. It creates a second record through the UI, saves and reloads its draft, submits the draft to Go and checks the returned ID and name against the saved card, a direct reload and the row reopened from the list. Manual sign-in checks without this marker skip the release and record checks.

The live record fixture controls WebSocket frames and HTTP responses independently. It covers reconnection, pending input, access changes, linked values and virtual scrolling across rows and columns. For the server side of the protocol, see the [Go checks with loopback WebSockets](#focused-checks). For changes to actual sign-in, permissions or persistence, verify the affected flow with real services and the relevant accounts.

### Interaction checks

User interface changes must be verified in the running application, either directly or through browser tests.

Successful builds, static analysis, and isolated component tests are not sufficient evidence of correct user interaction.

When modifying shared components, verify their affected consumers and the different applicable usage contexts.

For P1 menu dragging, exercise [CRM layout editing](../mp-frontend/e2e/workspace-navigation.spec.ts) and [shared task lists](../mp-frontend/e2e/workspace-tasks.spec.ts). Verify the cursor on press, after activation, on release and after Escape. For P1 [pipeline dragging](../mp-frontend/e2e/workspace-builder-board.spec.ts), check allowed and unavailable stages, cancellation, delayed responses and validation failures.

For Maia controls, run the P1 Chromium checks in [field editing](../mp-frontend/e2e/field-edit.spec.ts), [dashboard tabs](../mp-frontend/e2e/workspace-dashboard.spec.ts) and [workflow actions](../mp-frontend/e2e/workspace-workflows.spec.ts). Check the tiled collection caption and underline, the focus frame on linear fields, separate round tab commands and the 18 color choices. The [workspace session checks](../mp-frontend/e2e/workspace-session.spec.ts) cover saving a personal accent for both schemes, reloading and restoring the inherited color.

Run P1 [field help scenarios](../mp-frontend/e2e/field-help.spec.ts) in Chromium with controlled responses. Check Tab and Shift+Tab, simultaneous focus and hover on different fields, Escape without losing input, validation priority and touch dismissal. Check the [login tab order](../mp-frontend/e2e/auth-focus.spec.ts) and the preview in `builder-fields.spec.ts`. For related tables, run the `a related table filters` case in `workspace.spec.ts` and verify sorting and filtering within the same relation.

For [workspace spacing](architecture/NAVIGATION.md#workspace-spacing), run the P1 Chromium scenarios in `workspace-views.spec.ts`, `workspace-tasks.spec.ts` and `workspace-resource-category.spec.ts`. They cover the List width boundary, quick entry, side cards, anchored menus, centered dialogs and switching to wider presentations. The P1 checks in `workspace.spec.ts` and `workspace-workflows.spec.ts` compare the content origin across settings pages and administration tabs and exercise commands in narrow panes. In the Environment variables scenario in `workspace-storage.spec.ts`, check custom theme insets, two 320 px columns and how they fit a narrow screen.

P1 Chromium checks for [deletion commands](architecture/CLIENT_RUNTIME.md#control-colors-and-grouping) use the [current theme color](../mp-frontend/e2e/danger.ts). Run the card, comment and layout scenarios in `workspace.spec.ts`, row and view menus in `workspace-views.spec.ts`, drafts in `workspace-calendar.spec.ts` and lists, boards and trash in `workspace-tasks.spec.ts`. The object, profile avatar, webhook and automation scenarios in `workspace-builder-board.spec.ts`, `workspace-session.spec.ts`, `workspace-integrations.spec.ts` and `workspace-workflows.spec.ts` cover administrative controls. Include the checks for clearing a value, unlinking a member, cancellation and restoration.

P1 checks for live highlights cover [cancellation and repeated changes](../mp-frontend/src/ui/highlight.test.ts), [write confirmation and batched changes](../mp-frontend/src/workspace/RecordList.test.tsx), [cards, linked sections and reconnection](../mp-frontend/e2e/workspace.spec.ts), [table focus, validation, layout and reduced motion](../mp-frontend/e2e/workspace-views.spec.ts) and [repeated navigation to nested settings](../mp-frontend/e2e/workspace-search.spec.ts).

The [Users and access browser scenarios](../mp-frontend/e2e/workspace-identity.spec.ts) cover delegated directory grants, invitations and account operations (P0), and a single toolbar, separate table queries, row commands and returning from side cards (P1). Run [workspace search](../mp-frontend/e2e/workspace-search.spec.ts) for per-directory queries and [CRM views](../mp-frontend/e2e/workspace-views.spec.ts) for ordinary view management. The P0 [account](../mp-frontend/src/workspace/Accounts.test.tsx) and [identity](../mp-frontend/src/workspace/Identity.test.tsx) tests check confirmation, the selected account and delegated read-only commands.

For P0 [User card](../mp-frontend/src/workspace/UserAccess.test.tsx) checks, run the [Chromium scenario](../mp-frontend/e2e/workspace-identity.spec.ts) for direct roles and groups, confirmation, password changes and reset. With disposable PostgreSQL and Redis, run [TestBrowserCredentialLifecycle](../mp-backend/internal/app/credential_integration_test.go) and the [administrator tests](../mp-backend/internal/postgres/administrator_test.go) for API accounts, concurrent demotions, blocked administrators, replay, revoked approvals and task assignments under direct and inherited access.

P0 coverage for the [role matrix](architecture/ACL.md#role-templates-creation-and-migration) includes [field inheritance, scope changes, attribute exceptions and read-only General](../mp-frontend/src/workspace/Identity.test.tsx), [aligned columns across role tabs, expansion from any point in the name cell or the keyboard, field search, inherited levels on hover and focus, scrolling and saving several objects](../mp-frontend/e2e/workspace-identity.spec.ts), [row-specific values in tables and cards](../mp-frontend/e2e/workspace-views.spec.ts), [legacy deletion grants and combined roles](../mp-backend/internal/core/metadata/record_access_test.go) and [first-record creation, field writes, cards and table projections for an employee and an API user](../mp-backend/internal/app/metadata_login_integration_test.go).

P0 role creation checks cover [empty grants, new objects and retry after restart](../mp-backend/internal/app/record_graph_integration_test.go) and [copying General and a custom role, field and booking exceptions, membership isolation and rejection](../mp-backend/internal/app/role_copy_integration_test.go). Run `TestBrowserAdministratorPublishesDurableMetadata/role_copy` with disposable PostgreSQL and Redis. Check [administrator and delegated controls](../mp-frontend/src/workspace/Identity.test.tsx) and [copying from a row, correcting a duplicate key and editing the copy in Chromium](../mp-frontend/e2e/workspace-identity.spec.ts).

P0 coverage for General includes [accepted empty and sparse policies](../mp-backend/internal/core/metadata/instance/legacy_acl_test.go), [factory changes across all objects, memberships and effective employee access](../mp-backend/internal/core/metadata/instance/role_upgrade_integration_test.go), [native transfer](../mp-backend/internal/postgres/native_transfer_test.go) and [restored task permissions](../mp-backend/internal/postgres/restore_permissions_test.go). Run the upgrade and transfer tests with disposable PostgreSQL. In `mp-backend`, run `go run ./tools/generalacl -check` to verify the generated factory ACLs.

P0 checks for [object and field access](architecture/ACL.md#managing-a-policy) cover [inherited limits, read-only General, stale drafts and cancellation](../mp-frontend/src/workspace/Builder.test.tsx) and [multi-role saves, retry and navigation in Chromium](../mp-frontend/e2e/builder-fields.spec.ts). Run `TestBrowserAdministratorPublishesDurableMetadata/role_publishes` with disposable PostgreSQL and Redis for two administrators editing the same policy, rejection of a partial or stale replacement and the resulting access of an employee and API user with two roles.

P0 task permissions checks cover [role draft changes](../mp-frontend/src/workspace/Identity.test.tsx), [task fields and management selectors](../mp-frontend/e2e/workspace-identity.spec.ts), [personal list creation in the menu](../mp-frontend/e2e/workspace-tasks.spec.ts), [personal and shared operations, invited readers and booking without management on PostgreSQL](../mp-backend/internal/postgres/task_management_test.go) and [explicit board and column permissions](../mp-backend/internal/postgres/task_boards_test.go).

P0 booking checks cover [role publication through browser and API accounts](../mp-backend/internal/app/metadata_login_integration_test.go), [compound reservations, schedule locks and mixed task plans](../mp-backend/internal/postgres/booking_access_test.go), [booking exceptions in the role matrix](../mp-frontend/e2e/workspace-identity.spec.ts), [calendar access](../mp-frontend/e2e/workspace-calendar.spec.ts) and [resource choices in the card and calendar, including the global backlog dialog](../mp-frontend/e2e/workspace-calendar-resources.spec.ts).

P0 coverage for [CRM task access](architecture/GO_TASKS.md#visibility-and-assignments) includes [employee and API access, candidate counts and atomic branch moves](../mp-backend/internal/postgres/task_crm_access_test.go), [placement validation](../mp-backend/internal/api/recordhttp/query_test.go) and [choosing an assignee for a CRM record or private list in Chromium](../mp-frontend/e2e/workspace-tasks.spec.ts).

P0 [assignment revocation checks](../mp-backend/internal/postgres/task_assignment_test.go) cover module and object permissions, direct and group roles, CRM ownership, stale confirmations and transactional list changes. Run `TestRecordGraphThroughBrowserAndPublicAPI/shared_list_access_without_editor` with disposable PostgreSQL and Redis to check the browser response and the integration's view of the result. [TestTaskListRebooking](../mp-backend/internal/postgres/booking_assignee_test.go) verifies one or multiple synchronized bookings and rollback on stale choices. The [Chromium list scenarios](../mp-frontend/e2e/workspace-tasks.spec.ts) use controlled responses for concurrent edits, the task count, cancellation, clearing, reassignment, confirmation of each role and retry after rejection.

The P0 browser fixtures for [settings dialogs](architecture/UI_COMPONENTS.md#settings-dialogs) cover [view dismissal, focus and edited relations](../mp-frontend/e2e/builder-fields.spec.ts), [role permissions on a narrow screen](../mp-frontend/e2e/workspace-identity.spec.ts), [one-time values](../mp-frontend/e2e/workspace-integrations.spec.ts) and [storage permissions, provider forms, folder selection, confirmation, delayed writes and retry](../mp-frontend/e2e/workspace-storage.spec.ts). P0 client tests in `Builder.test.tsx`, `PipelineSettings.test.tsx` and `Operations.test.tsx` check incomplete catalog entries, import previews, pipeline drafts and schedule edits.

Checks must account for actual interface behavior, handling of user actions, data state, errors, and access restrictions.

Changes affecting responsive behavior must be verified across the relevant supported screen sizes and interaction methods.

The product owner evaluates significant changes to user-facing behavior and the interface.

User acceptance does not replace engineering verification and is not mandatory for every minor interface fix.

## Release Testing

General release testing requirements are defined in [RELEASING.md](RELEASING.md).

Release test suites are cumulative. Each level includes the mandatory checks of the preceding level.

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

A Go preview verifies the specific [CI jobs](#go-backend-checks) and their compiled image. Public release verification additionally requires the applicable operating scenarios and release artifacts. The preview has no supported cross-version upgrade or rollback matrix.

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

From the repository root, use a Linux or WSL host with the [development prerequisites](DEVELOPMENT.md#development-environment) and Python 3 for the HTTP probes. The following checks create their own temporary projects and data.

| Command | Scope |
| --- | --- |
| `bash scripts/dev/test-go-container.sh --fresh-install` | Start through the development installer and proxy. Verify migration on the empty installation, first registration and record creation. Check a repeat start, cold restart with persistent data, session reuse, key and storage continuity and the installer response to manual maintenance. |
| `bash scripts/dev/test-go-container.sh` | Exercise the extended development lifecycle including offline compilation, Go checks, mounted data, proxy behavior, dependency outages, server restart, source update, rejected rollback and shutdown. |
| `bash scripts/ci/test-go-production.sh mpcrm-go:preview-<commit>` | Use the locally loaded [Go preview](RELEASING.md#go-backend-preview) from the matching revision. Replace `<commit>` with its full SHA. Verify explicit migration, HTTP and CLI behavior, a cold restart and a persistent pause. Check that the application disconnected from PostgreSQL, that a write and implicit resume fail while paused, and that cache clearing preserves the draft and session. |

The [Go preview test](../scripts/ci/test-go-production.sh) also exercises the backup tool with and without saved settings. It restores the encrypted `settings/accepted` and its separate key after an interrupted address change, excludes `settings/trial`, checks the recovered configuration and rejects missing or incorrect keys.

A successful pause check proves that the tested application stopped serving traffic. Verify data restoration separately using an isolated copy of the complete [backup set](OPERATIONS.md#backup-and-recovery).

For the production archive, run `node --test scripts/ci/upgrade-drill.test.mjs scripts/ci/upgrade-compose.test.mjs` to check the P0 release matrix, image selection, recovery sequence and failure cases with controlled inputs. Check that one authenticated release listing covers the matrix and each source downloads once. Each route must recheck the three GitHub SHA-256 digests and unpack into a fresh directory. Reject missing, ambiguous or altered assets, including changes between routes. Verify cache removal on success and failure. Release validation runs the [Compose transition tests](../scripts/ci/upgrade-compose.mjs) against the candidate image. Each scenario retains its project, mounts, credentials and installation identity. It checks the images and installer log, reopens the original session and Redis draft, reads earlier records and attachments and writes new ones.

- Alpha.3 to alpha.4 and back must preserve schema and metadata through writes in both directions and a retry after server replacement.
- Alpha.5 to alpha.6 uses the source archive with its data directories and one-shot directory initializer. Verify backup recovery, retry after a server interruption, preserved identity, schema, metadata and writes, and zero migrations on both starts. The older client cannot read the new display settings.
- Alpha.3 and alpha.4 each upgrade directly to both alpha.5 and alpha.6. Copy local storage, rehearse recovery of the original backup and interrupt the new server while migration is pending. Retry in the same project and verify the migrated tables and column types for the task column rules and their registration, comments, transfer history, card defaults, workflow actions and runs, outgoing rules, receipts, quotas, alerts, searchable documents, job ordering and storage OAuth. Recreate the application containers. The second start must retain the updated metadata and data without repeating the migration. The [column rule upgrade test](../mp-backend/internal/postgres/kanban_conditions_test.go) verifies that adding the rule store preserves existing columns and that losing a registered store requires recovery. The [task board upgrade test](../mp-backend/internal/postgres/task_board_upgrade_test.go) checks existing limits and columns after the new optional fields are published. A newly registered action table may be empty. The [PostgreSQL upgrade test](../mp-backend/internal/postgres/workflow_action_upgrade_test.go) separately checks that the old command and receipt still work after repeated migration, the draft survives and a new command can run alongside the old one.
- Alpha.6 to alpha.7 uses the source archive with its existing data directories. Verify backup recovery, retry after an interrupted server replacement, preserved identity, schema, metadata and writes, and zero migrations on both starts. Do not test or advertise an image-only rollback; alpha.7 is forward-only, and recovery to an earlier release requires restoring the backup and file stores separately.
- Alpha.3 through alpha.6 each upgrade directly to alpha.7. Preserve existing data and file stores, interrupt and retry the update in the same project, verify that only alpha.3 and alpha.4 run the alpha.5 migration, and confirm the second start retains data without repeating it. Recovery to an older client requires the original backup and matching file stores.
- Alpha.3 through alpha.7 each upgrade to beta.1 with a required backup. Apply the combined migration once. Verify the PostgreSQL catalog revision and removal of the verified legacy metadata files. Read a preserved `reminderMinutes` and save additional `reminderOffsets` via HTTP. Verify a second start without migration.
- Beta.2 repeats the direct alpha routes and adds beta.1. From beta.1, verify the existing PostgreSQL catalog before the update, identical schema and metadata after interruption and retry, reminder edits after restart, backup recovery and zero installation migrations.

Operational checks are performed in environments that reproduce supported installation and operating configurations.

For a public release, verify all applicable scenarios below.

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

## Performance Testing

Measurable performance criteria and corresponding verification conditions must be defined for critical and performance-sensitive mechanisms.

Select suitable measurements from these examples.

- Operation execution times and response latency.
- Throughput.
- Memory and CPU consumption.
- Number of calls to the database and external dependencies.
- Behavior as data volumes and concurrent workloads increase.

Acceptable performance levels and constraints are defined by the corresponding requirements and architectural contracts.

Performance checks are performed when relevant mechanisms change and as part of release verification according to the established procedures.

Results must be compared under equivalent conditions, accounting for the environment, data volume, workload characteristics, and system configuration.

Use the [wide HTTP matrix](#wide-record-query-measurements-in-go) and [page and relation checks](#go-record-page-and-inverse-relation-costs) to separate SQL, application and transfer costs. Collect timings without race instrumentation, then verify concurrency in a separate run.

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

Check for and correct the following causes of instability.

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

Review the test suite for the following problems.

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

Verification results must identify the following.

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
go test -count=1 -v -run '^Test(RulePage.*|InverseClear.*|InverseRemovalBudget|BatchFKConflict.*|HeavyPageCost|QueryPageBound|QueryPageBudget.*|PageAccessReusesOnlyMatchingRowScopes|PageRelationBatchCost|RelatedDisplayFields.*|DraftRelatedDisplayFields|HiddenRecordFieldPublication)$' ./internal/postgres
go test -run '^$' -bench '^BenchmarkLivePageWire$' -benchmem ./internal/api/web
```

- Check [related display values](architecture/QUERY_API_GO.md#related-display-fields) with repeated targets, two steps, restricted attributes and draft nodes. Compare the SQL counts for one and many roots. Republish a hidden field and verify that both stored values and files become available again when visibility is restored. Run `TestRecordGraphThroughBrowserAndPublicAPI` in `./internal/app` with Redis to cover both transports and private draft revisions.
- Compare statement counts for 1, 10 and 100 rows sharing one rule dependency. Check that the editor state still reflects the related value and that export reads skip presentation rules. The two-hop case varies visibility across roots.
- Compare inverse clears at the same sizes, including statements inside pgx batches. Exercise scoped writers separately. Excessive discovered work must fail before changing links. A failed batched assignment must identify the submitted endpoint and roll back every affected owner.
- Follow the query cursor through 100 rows of 256 KiB each. Compare the PostgreSQL row counts for the body projection with the number delivered. Verify all IDs and payloads, including the final short page.
- Compare the live frame for an initial window with a single changed link title at a fixed root version. The benchmark includes comparison and JSON encoding for 40 or 200 rows with 100 fields and 20 links. `JSON-B/frame` excludes WebSocket framing and compression. The timing excludes SQL, network transfer and browser rendering.

Use the [wide HTTP matrix](#wide-record-query-measurements-in-go) to check that small scalar projections retain their fast path. To diagnose duplicate serialization, pass `-cpuprofile` and `-memprofile` with private temporary paths and inspect `go tool pprof -alloc_objects` and the CPU profile. The profiles cover setup and client decoding as well as server work. Compare the warm request counters separately.

### Portable message checks

Run `go test ./internal/core/messages ./internal/core/jobs` in mp-backend
and `pnpm test src/message-ref.test.ts src/message-ref-schema.test.ts src/ui/feedback/Feedback.test.tsx src/workspace/RecordInput.test.tsx`
in mp-frontend. These core and component tests cover the [portable message
contract](architecture/LOCALIZATION.md#portable-messages). In a browser,
keep a related rejection open, change its field caption, hide the field,
switch language and replace the session. Check that the caption follows
visibility, the rejected edit is never replayed and the next session has
no stale rejection.

For P1 parity, compare `TestPairBudget` and `message-ref.test.ts` at the
256-step limit and one step beyond it. Check that a pair uses only
`crm.listPair` and that both renderers count each inserted separator.
The shared four-list example exceeds the budget by one visit. Both
locales must return an em dash, as specified in the [rendering limits](architecture/LOCALIZATION.md#portable-messages).

For [diagnostic events](architecture/RECORDS.md#diagnostic-events), P0
`TestDiagnosticSharesLogIDAndOnlyPublicReasons` in `internal/api/recordhttp`
checks correlation, public causes and collection addressing. P1
`src/records.test.ts` covers nested references, truncation and compatibility
with missing or malformed events. P1 `src/message-ref-schema.test.ts` checks argument and path limits and preservation of independent reasons when a message is damaged.

### Translation editor

P0 checks cover explicit publication and reset in `Builder.test.tsx` and `workspace-builder-board.spec.ts` (filter `translation`). Run `go test ./internal/core/metadata/instance -run TranslationFiles` for revision checks and cross-locale persistence.

Run the P0 client tests in `i18n.test.ts`, `ui/component-labels.test.ts`, `workspace/workspace-labels.test.tsx`, `ui/records/RecordTable.test.tsx`, `ui/feedback/Feedback.test.tsx` and `workspace/schema.test.ts` for bilingual catalog parity, accessible names, nested validation messages, publication and reset. With a disposable installation, publish a login label and a private navigation caption. Verify the signed-in navigation, then check the login label in a separate session and confirm that neither anonymous authentication response exposes the private caption. Restore the original messages and verify the navigation again.
