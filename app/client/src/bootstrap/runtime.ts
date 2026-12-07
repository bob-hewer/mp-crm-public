import { defineAsyncComponent, type App } from 'vue';
import {
  recordCardNotice,
  recordCardView,
  recordOpeningView,
} from '@core/records/record-card-view';
import { QueryClient } from '@tanstack/vue-query';
import {
  ReservationRelease,
  reservationReleasePort,
} from '@core/resources/release-future-reservations';
import { TaskSchedules, taskSchedulesPort } from '@core/records/task-schedules';
import { configureLiveQueries, invalidateRecords } from '@core/query/invalidation';
import { HttpClient } from '@core/http/http-client';
import { RequestEpoch } from '@core/http/request-epoch';
import { ApiError, ContractError, isAbort } from '@core/http/errors';
import { administrator } from '@core/auth/contracts';
import { AuthApi } from '@core/auth/auth-api';
import { SessionCoordinator } from '@core/auth/session-coordinator';
import { RecordsApi } from '@core/records/records-api';
import { PipelinesApi, pipelinesPort } from '@core/pipelines/pipelines-api';
import { OptionsApi, optionsPort } from '@core/fields/options-api';
import {
  PhoneDefaultsApi,
  phoneDefaultsPort,
  phoneDefaultsKey,
  type PhoneDefaultsResponse,
} from '@core/fields/phone-defaults';
import { initialPhoneDefaults } from '@core/fields/contact-values';
import { PipelineInputs, pipelineInputsPort } from '@core/pipelines/pipeline-inputs';
import { pipelineWorkflowsPort } from '@core/pipelines/pipeline-workflows';
import { MetadataApi } from '@core/metadata/metadata-api';
import { RelationsApi } from '@core/relations/relations-api';
import { PresentationsApi } from '@core/presentation/presentations-api';
import { PreferencesApi } from '@core/preferences/preferences-api';
import { ResourcePlanningApi, resourcePlanningPort } from '@core/resources/resource-planning';
import { ResourcesApi } from '@core/resources/resources-api';
import { LiveUpdates } from '@core/runtime/live-updates';
import { FieldHighlights, fieldHighlightsPort } from '@core/fields/field-highlight';
import { FieldEditing, fieldEditingPort } from '@core/fields/field-editing';
import { namedRoute, routeNames, taskObjectKey } from '@core/routing/routes';
import {
  filterBuilderViewPort,
  recordCreationViewPort,
  recordViewSettingsPort,
  tableColoringSettingsPort,
  taskListTypeSettingsPort,
  recordLayoutAuthoringPort,
  contextConfigurationDialogPort,
  sessionPort,
  recordsPort,
  metadataPort,
  relationsPort,
  presentationsPort,
  preferencesPort,
  resourcesPort,
  layoutEditorPort,
  navigationAuthoringPort,
  fieldsPort,
  menuPort,
  type MenuContribution,
} from '@core/runtime/ports';
import { BackupApi } from '@platform/identity/application/backup-api';
import { IdentityApi } from '@platform/identity/application/identity-api';
import { userCreation } from '@platform/identity/application/user-creation';
import { AccessApi } from '@platform/identity/application/access-api';
import { backupPort, identityPort, integrationsPort } from '@platform/identity/ports';
import { IntegrationsApi } from '@platform/identity/application/integrations-api';
import { ConfigurationApi } from '@platform/configuration/application/configuration-api';
import { ConfigurationDraftState } from '@platform/configuration/application/configuration-draft-state';
import { LayoutDraftPreview } from '@platform/configuration/application/layout-draft-preview';
import { NavigationAuthoringAdapter } from '@platform/configuration/application/navigation-authoring-adapter';
import { configurationPort } from '@platform/configuration/ports';
import type { ObjectAccessRole } from '@platform/configuration/ports';
import { HumanTasksApi } from '@platform/automations/application/human-tasks-api';
import { humanTasksPort, workflowsPort, workflowActorsPort } from '@platform/automations/ports';
import { WorkflowsApi, definitionSchema } from '@platform/automations/application/workflows-api';
import { emptyGraph } from '@platform/automations/application/graph';
import { RecordActionsApi } from '@platform/automations/application/record-actions-api';
import { recordActionsPort } from '@core/records/action-port';
import { OperationsApi } from '@platform/operations/application/operations-api';
import { operationsPort } from '@platform/operations/ports';
import { fieldRebuildPort } from '@core/fields/rebuild-port';
import { createFieldRuntime } from './register-fields';
import { CollaborationApi, collaborationPort } from '@core/collaboration/api';
import { UserNotificationsApi, userNotificationsPort } from '@core/ui/user-notifications-api';
import { richTextBlocksPort } from '@core/fields/rich-text-blocks';
import { createRichTextBlocks } from './rich-text';
import { InlineDraftRecovery, inlineDraftRecoveryPort } from '@core/forms/inline-draft-recovery';

export function createRuntime() {
  const cache = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 15000,
        refetchOnWindowFocus: true,
        retry: (count, error) =>
          !isAbort(error) &&
          !(error instanceof ContractError) &&
          !(error instanceof ApiError && error.status >= 400 && error.status < 500) &&
          count < 1,
      },
      mutations: { retry: false },
    },
  });
  configureLiveQueries(cache);
  const epoch = new RequestEpoch();
  const sessionRef: { current?: SessionCoordinator } = {};
  const highlights = new FieldHighlights();
  const editing = new FieldEditing(cache, highlights);
  const http = new HttpClient(
    window.fetch.bind(window),
    epoch,
    {
      csrfToken: () => sessionRef.current?.csrfToken(),
      expired: () => sessionRef.current?.expire(),
      refreshCsrf: async (token) => {
        await sessionRef.current?.refreshCsrf(token);
      },
    },
    () => editing.headers(),
  );
  const auth = new AuthApi(http);
  const session = new SessionCoordinator(auth, cache, epoch);
  sessionRef.current = session;
  const metadata = new MetadataApi(http);
  const pipelineInputs = new PipelineInputs();
  const schedules = new TaskSchedules(http, (ids) => void invalidateRecords(cache, { Task: ids }));
  const reservationRelease = new ReservationRelease();
  const records = new RecordsApi(http, pipelineInputs, schedules, reservationRelease);
  const inlineDrafts = new InlineDraftRecovery(
    epoch,
    (key, id) => records.get(key, id),
    (key) => metadata.object(key),
  );
  const live = new LiveUpdates(cache, session, editing, undefined, (scopes) =>
    inlineDrafts.revalidate(scopes),
  );
  session.onExpired(() => live.stop());
  const configuration = new ConfigurationApi(http);
  const configurationDraft = new ConfigurationDraftState(epoch);
  const identity = new IdentityApi(http);
  const access = new AccessApi(http);
  const configurationAccess = {
    async roles(signal?: AbortSignal): Promise<ObjectAccessRole[]> {
      const result: ObjectAccessRole[] = [];
      for (let offset = 0; offset < 1000; offset += 50) {
        const page = await identity.list('roles', offset, signal);
        result.push(
          ...page.map((role) => ({
            id: role.id,
            label:
              typeof role.values['name'] === 'string' && role.values['name'].trim()
                ? role.values['name']
                : role.id,
            disabled: role.values['disabled'] === true,
          })),
        );
        if (page.length < 50) break;
      }
      return result;
    },
    policy: (roleId: string, signal?: AbortSignal) => access.policy(roleId, signal),
    savePolicy: (
      roleId: string,
      expectedPolicyRevision: number,
      permissions: Parameters<AccessApi['savePolicy']>[2],
    ) => access.savePolicy(roleId, expectedPolicyRevision, permissions),
  };
  const menu: readonly MenuContribution[] = [
    { to: namedRoute(routeNames.catalogs), labelKey: 'catalogs', icon: 'book-2', admin: true },
    {
      to: namedRoute(routeNames.metadataSettings),
      labelKey: 'metadataSettings',
      icon: 'database',
      admin: true,
    },
    { to: namedRoute(routeNames.storage), labelKey: 'storage', icon: 'database', admin: true },
    {
      to: namedRoute(routeNames.entityManager),
      labelKey: 'objects',
      icon: 'adjustments-horizontal',
      admin: true,
    },
    {
      to: namedRoute(routeNames.localization),
      labelKey: 'translations',
      icon: 'language',
      admin: true,
    },
    { to: namedRoute(routeNames.users), labelKey: 'users', icon: 'users', admin: true },
    { to: namedRoute(routeNames.groups), labelKey: 'groups', icon: 'users-group', admin: true },
    { to: namedRoute(routeNames.roles), labelKey: 'roles', icon: 'shield', admin: true },
    {
      to: namedRoute(routeNames.integrations),
      labelKey: 'apiIntegrations',
      icon: 'key',
      admin: true,
    },
    { to: namedRoute(routeNames.jobs), labelKey: 'jobs', icon: 'activity', admin: true },
    { to: namedRoute(routeNames.audit), labelKey: 'audit', icon: 'history', admin: true },
    {
      to: namedRoute(routeNames.workflowActions),
      labelKey: 'workflowActions',
      icon: 'player-play',
      admin: true,
    },
    { to: namedRoute(routeNames.workflows), labelKey: 'workflows', icon: 'bolt', admin: true },
  ];
  return {
    cache,
    session,
    syncLive: () => live.sync(),
    prepareLive: (objectKey?: string) => live.prepareObject(objectKey),
    stopLive: () => live.stop(),
    install(app: App) {
      app.provide(inlineDraftRecoveryPort, inlineDrafts);
      app.provide(
        recordOpeningView,
        defineAsyncComponent(() => import('@core/records/views/RecordOpeningHost.vue')),
      );
      const userRecordPanel = defineAsyncComponent(
        () => import('@platform/identity/views/UserRecordPanel.vue'),
      );
      app.provide(recordCardView, (objectKey) =>
        objectKey === 'User' ? userRecordPanel : undefined,
      );
      const taskWorkflowNotice = defineAsyncComponent(
        () => import('@platform/automations/views/TaskWorkflowNotice.vue'),
      );
      app.provide(recordCardNotice, (objectKey) =>
        objectKey === taskObjectKey ? taskWorkflowNotice : undefined,
      );
      const recordCreate = defineAsyncComponent(
        () => import('@core/records/views/RecordCreate.vue'),
      );
      app.provide(recordCreationViewPort, {
        resolve: (definition, context) =>
          definition.key === 'User'
            ? context !== 'relation' && administrator(session.current())
              ? recordCreate
              : undefined
            : definition.actions['create']
              ? recordCreate
              : undefined,
        command: (definition) =>
          definition.key === 'User'
            ? userCreation(definition, identity, () =>
                cache.invalidateQueries({ queryKey: ['identity'] }),
              )
            : undefined,
      });
      app.provide(
        recordViewSettingsPort,
        defineAsyncComponent(
          () => import('@platform/configuration/views/RecordViewSettingsDialog.vue'),
        ),
      );
      app.provide(
        tableColoringSettingsPort,
        defineAsyncComponent(
          () => import('@platform/configuration/views/TableColoringSettingsDialog.vue'),
        ),
      );
      app.provide(sessionPort, { coordinator: session, api: auth });
      app.provide(
        taskListTypeSettingsPort,
        defineAsyncComponent(() => import('@platform/tasks/TaskListTypeSettings.vue')),
      );
      app.provide(
        recordLayoutAuthoringPort,
        defineAsyncComponent(
          () => import('@platform/configuration/views/RecordLayoutAuthoring.vue'),
        ),
      );
      app.provide(recordsPort, records);
      app.provide(
        contextConfigurationDialogPort,
        defineAsyncComponent(
          () => import('@platform/configuration/views/ContextConfigurationDialog.vue'),
        ),
      );
      app.provide(pipelinesPort, new PipelinesApi(http));
      app.provide(pipelineInputsPort, pipelineInputs);
      app.provide(taskSchedulesPort, schedules);
      app.provide(reservationReleasePort, reservationRelease);
      app.provide(fieldEditingPort, editing);
      app.provide(fieldHighlightsPort, highlights);
      app.provide(collaborationPort, new CollaborationApi(http));
      app.provide(userNotificationsPort, new UserNotificationsApi(http));
      app.provide(richTextBlocksPort, createRichTextBlocks());
      app.provide(metadataPort, metadata);
      app.provide(relationsPort, new RelationsApi(http));
      app.provide(presentationsPort, new PresentationsApi(http, pipelineInputs));
      app.provide(preferencesPort, new PreferencesApi(http, () => live.prepare()));
      app.provide(resourcePlanningPort, new ResourcePlanningApi(http));
      app.provide(resourcesPort, new ResourcesApi(http));
      const layoutPreview = new LayoutDraftPreview(configurationDraft);
      app.provide(layoutEditorPort, {
        dashboard: configurationDraft.dashboard,
        editing: () => configurationDraft.layoutEditing.value,
        actions: defineAsyncComponent(
          () => import('@platform/configuration/views/LayoutEditorActions.vue'),
        ),
        hasChanges: () =>
          !!configurationDraft.session.value?.dirty || configurationDraft.dashboard.dirty.value,
        busy: () => configurationDraft.busy.value,
        kanban: (columns, metadata) => layoutPreview.kanban(columns, metadata),
        table: (source, keys, size) => layoutPreview.table(source, keys, size),
        miniTable: (metadata, widget, variant, value) =>
          layoutPreview.miniTable(metadata, widget, variant, value),
        layout: (layout, metadata, template) => layoutPreview.layout(layout, metadata, template),
        metadata: (metadata) => layoutPreview.metadata(metadata),
      });
      app.provide(optionsPort, new OptionsApi(http));
      app.provide(phoneDefaultsPort, new PhoneDefaultsApi(http));
      app.provide(
        navigationAuthoringPort,
        new NavigationAuthoringAdapter(configuration, configurationDraft),
      );
      app.provide(
        filterBuilderViewPort,
        defineAsyncComponent(() => import('@core/filters/FilterBuilder.vue')),
      );
      app.provide(
        fieldsPort,
        createFieldRuntime(
          () => cache.getQueryData<PhoneDefaultsResponse>(phoneDefaultsKey) ?? initialPhoneDefaults,
        ),
      );
      app.provide(menuPort, menu);
      app.provide(backupPort, new BackupApi(http));
      app.provide(identityPort, { identity, access });
      app.provide(integrationsPort, new IntegrationsApi(http));
      app.provide(configurationPort, {
        api: configuration,
        draft: configurationDraft,
        access: configurationAccess,
      });
      const operations = new OperationsApi(http);
      app.provide(operationsPort, operations);
      app.provide(fieldRebuildPort, {
        async rebuild(command) {
          await operations.rebuild(command);
        },
        async fillGenerated(command) {
          await operations.fillGenerated(command);
        },
      });
      app.provide(humanTasksPort, new HumanTasksApi(http));
      const workflows = new WorkflowsApi(http);
      app.provide(workflowsPort, workflows);
      app.provide(pipelineWorkflowsPort, {
        async create(objectKey, requestedName) {
          const name = requestedName.slice(0, 120);
          return workflows.save(crypto.randomUUID(), 0, {
            format_version: 1,
            name,
            trigger: { kind: 'pipeline_transition', object_key: objectKey, config: {} },
            graph: emptyGraph(),
          });
        },
        async list(objectKey, signal, linkedIds = []) {
          const catalogue = await workflows.list(signal);
          return {
            items: catalogue.items
              .filter((workflow) => {
                const parsed = definitionSchema.safeParse(workflow.draft);
                return (
                  linkedIds.includes(workflow.id) ||
                  (parsed.success &&
                    parsed.data.trigger.kind === 'pipeline_transition' &&
                    parsed.data.trigger.object_key === objectKey)
                );
              })
              .map(({ id, name, publishedVersionId }) => ({
                id,
                name,
                published: !!publishedVersionId,
              })),
          };
        },
      });
      app.provide(workflowActorsPort, {
        list: (offset, signal) => identity.list('users', offset, signal),
        get: (id, signal) => identity.get('users', id, signal),
      });
      app.provide(recordActionsPort, new RecordActionsApi(http, cache));
    },
  };
}
