import '../../src/styles/main.css';
import '@core/shell/card-shell.css';
import { createApp, h, type VNode } from 'vue';
import { createPinia } from 'pinia';
import { VueQueryPlugin } from '@tanstack/vue-query';
import {
  createRouter,
  createMemoryHistory,
  RouterView,
  RouterLink,
  type RouteLocationNormalizedLoaded,
} from 'vue-router';
import ui from '@nuxt/ui/vue-plugin';
import UApp from '@nuxt/ui/components/App.vue';
import { createRuntime } from '../../src/bootstrap/runtime';
import { field, object } from '../unit/fixtures';
import { metadataPort, recordsPort, relationsPort } from '@core/runtime/ports';
import { RecordsApi } from '@core/records/records-api';
import { RelationsApi } from '@core/relations/relations-api';
import { MetadataApi } from '@core/metadata/metadata-api';
import type { IHttpClient } from '@core/http/i-http-client';
import { ApiError } from '@core/http/errors';
import {
  WorkflowsApi,
  definitionSchema,
  type ActionRecord,
} from '@platform/automations/application/workflows-api';
import InlineWorkflowForms from '@platform/automations/views/InlineWorkflowForms.vue';
import { HumanTasksApi } from '@platform/automations/application/human-tasks-api';
import { workflowsPort, humanTasksPort, workflowActorsPort } from '@platform/automations/ports';
import { automationRoutes } from '@platform/automations/routes';
import {
  emptyGraph,
  type WorkflowGraph,
  type WorkflowNode,
} from '@platform/automations/application/graph';
import RecordActionBar from '@core/records/views/RecordActionBar.vue';
import { recordActionsPort } from '@core/records/action-port';
import { RecordActionsApi } from '@platform/automations/application/record-actions-api';
import ActionControls from './ActionControls.vue';
import { sessionKey } from '@core/auth/contracts';
import { routeNames, routePaths } from '@core/routing/routes';
import { initialAppearance } from '@core/preferences/contracts';
import { provideMobileLayout } from '@core/layouts/use-mobile-layout';
import SettingsShell from '@core/shell/SettingsShell.vue';
import ShellModeSwitch from '@core/shell/ShellModeSwitch.vue';
const id = '00000000-0000-4000-8000-000000000010';
const publicationFailure = new URLSearchParams(location.search).has('publication-error');
const inlineLoops = new URLSearchParams(location.search).has('inline-loops');
const loopActionId = '00000000-0000-4000-8000-000000000042';
const metadata = object([
  field('name'),
  field('quantity', 'integer'),
  field('parent', 'relation', { config: { allowCreate: false } }),
]);
metadata.ui.color = '#9044bc';
metadata.relations = [
  {
    sourceObject: 'WorkItem',
    key: 'parent',
    field: 'parent',
    kind: 'many_to_one',
    direction: 'forward',
    cardinality: 'one',
    relatedObjects: ['WorkItem'],
  },
];
if (inlineLoops) {
  metadata.fields.push(field('children', 'relation_many'));
  metadata.relations.push({
    sourceObject: 'WorkItem',
    key: 'children',
    field: 'children',
    kind: 'many_to_many',
    direction: 'forward',
    cardinality: 'many',
    relatedObjects: ['WorkItem'],
  });
}
function inlineLoopGraph(): WorkflowGraph {
  const step = (
    id: string,
    kind: WorkflowNode['kind'],
    label: string,
    y: number,
    config: Record<string, unknown>,
  ): WorkflowNode => ({ id, kind, label, position: { x: 280, y }, config });
  const innerBody = emptyGraph();
  innerBody.nodes.push(
    step('read', 'read', 'Получить связанную', 220, {
      objectKey: 'WorkItem',
      recordId: { $expr: 'item' },
    }),
  );
  innerBody.edges.push({ source: 'trigger', target: 'read', port: 'next' });
  const outerBody = emptyGraph();
  outerBody.nodes.push(
    step('check', 'condition', 'Проверить запись', 220, {
      operator: 'gt',
      left: { $expr: 'item.version' },
      right: 0,
    }),
    {
      ...step('inner', 'foreach', 'Связанные записи', 380, {
        items: { $expr: 'item.values.children' },
      }),
      body: innerBody,
    },
    step('update', 'update', 'Обновить текущую', 700, {
      objectKey: 'WorkItem',
      recordId: { $expr: 'item.id' },
      values: { name: { $template: '{{ item.values.name }}' } },
    }),
  );
  outerBody.edges.push(
    { source: 'trigger', target: 'check', port: 'next' },
    { source: 'check', target: 'inner', port: 'true' },
    { source: 'inner', target: 'update', port: 'next' },
  );
  const graph = emptyGraph();
  graph.nodes[0]!.position.x = 880;
  graph.nodes.push(
    {
      ...step('outer', 'foreach', 'Выбранные записи', 220, { items: { $expr: 'input.records' } }),
      position: { x: 880, y: 220 },
      body: outerBody,
    },
    {
      ...step('after', 'http', 'После всех записей', 1020, {
        url: 'https://example.test/complete',
        method: 'POST',
        bodyEntries: [{ key: 'done', value: true }],
      }),
      position: { x: 880, y: 1020 },
    },
  );
  graph.edges.push(
    { source: 'trigger', target: 'outer', port: 'next' },
    { source: 'outer', target: 'after', port: 'next' },
  );
  return graph;
}
let saved = {
  id,
  name: 'Проверка редактора',
  revision: 1,
  publishedVersionId: null as string | null,
  active: false,
  draft: definitionSchema.parse({
    name: 'Проверка редактора',
    trigger: inlineLoops
      ? { kind: 'action', object_key: 'WorkItem', config: { actionId: loopActionId } }
      : { kind: 'action' },
    graph: inlineLoops
      ? inlineLoopGraph()
      : publicationFailure
        ? {
            nodes: [
              { id: 'trigger', kind: 'trigger', label: 'Триггер' },
              {
                id: 'create',
                kind: 'create',
                label: 'Создать запись',
                config: { objectKey: 'WorkItem', values: { name: 'Тест' } },
              },
            ],
            edges: [{ source: 'trigger', target: 'create' }],
          }
        : emptyGraph(),
  }),
};
const children = new Map<string, typeof saved>();
const actionRecords: ActionRecord[] = inlineLoops
  ? [
      {
        id: loopActionId,
        revision: 1,
        definition: {
          key: 'process',
          label: 'Обработать записи',
          object_key: 'WorkItem',
          scope: 'selection',
          mode: 'both',
        },
      },
    ]
  : [];
// Fixture-only observation of the actual save adapter; no production editor hook.
Object.assign(window, { workflowFixtureSnapshot: () => structuredClone(saved.draft) });
const inlineForm = new URLSearchParams(location.search).has('inline-form');
const delayedInvoke = new URLSearchParams(location.search).has('delayed-invoke');
let invoked = false;
const task = {
  id,
  runId: id,
  runRevision: 3,
  assigneeId: id,
  kind: inlineForm ? 'form' : 'approval',
  spec: {
    title: 'Согласовать тестовый запрос',
    description: 'Данные существуют только в памяти браузерной фикстуры.',
    fields: inlineForm
      ? [
          {
            key: 'songs',
            label: 'Songs',
            kind: 'collection',
            required: true,
            columns: new URLSearchParams(location.search).has('artist-rows')
              ? [
                  {
                    key: 'artists',
                    label: 'Artists',
                    kind: 'relation_many',
                    required: true,
                    allowedObjects: ['WorkItem'],
                  },
                  { key: 'song', label: 'Song title', kind: 'short_text', required: true },
                ]
              : [
                  { key: 'name', label: 'Song', kind: 'short_text', required: true },
                  new URLSearchParams(location.search).has('numeric-rows')
                    ? { key: 'note', label: 'Count', kind: 'integer', required: false }
                    : { key: 'note', label: 'Note', kind: 'short_text', required: false },
                  { key: 'composer', label: 'Composer', kind: 'short_text', required: false },
                  { key: 'comment', label: 'Comment', kind: 'short_text', required: false },
                ],
          },
        ]
      : new URLSearchParams(location.search).has('typed')
        ? [
            { key: 'quantity', label: 'Количество', kind: 'integer', required: true },
            {
              key: 'record',
              label: 'Связанная запись',
              kind: new URLSearchParams(location.search).has('multiple-relation')
                ? 'relation_many'
                : 'relation',
              required: true,
              allowedObjects: ['WorkItem'],
            },
          ]
        : [],
  },
  status: 'pending',
  response: null as unknown,
  createdAt: '2026-09-23T10:00:00Z',
  completedAt: null as string | null,
};
Object.assign(window, { inlineWorkflowResponse: () => JSON.parse(JSON.stringify(task.response)) });
// Test-only adapter: no workflow/record calls reach a live CRM or database.
const http: IHttpClient = {
  async request(path, decoder, options) {
    if (path === '/api/workflows/actions/catalogue') return decoder.parse({ items: actionRecords });
    if (path.startsWith('/api/workflows/actions/') && options?.method === 'POST') {
      const body = options.body as {
        expected_revision: number;
        definition: Record<string, unknown>;
      };
      const actionId = path.split('/').at(-1)!;
      const item = {
        id: actionId,
        revision: body.expected_revision + 1,
        definition: body.definition,
      };
      const index = actionRecords.findIndex((action) => action.id === actionId);
      if (index < 0) actionRecords.push(item);
      else actionRecords[index] = item;
      return decoder.parse(item);
    }
    if (path.startsWith('/api/workflow-actions')) {
      const prompt = {
        delivery: 'inline',
        title: 'Заготовка',
        description: '',
        fields: [{ key: 'name', label: 'Название', kind: 'short_text', required: true }],
      };
      if (options?.method === 'POST') {
        if (!delayedInvoke) return decoder.parse({ runId: id, status: 'queued' });
        await new Promise<void>((resolve) =>
          Object.assign(window, { confirmFixtureInvocation: resolve }),
        );
        invoked = true;
        return decoder.parse({
          runId: id,
          versionId: new URLSearchParams(location.search).has('republished')
            ? '00000000-0000-4000-8000-000000000022'
            : id,
          status: 'waiting',
          inlineForm: { ...task, spec: { ...prompt, title: 'Подтверждённая форма' } },
        });
      }
      return decoder.parse({
        items: [-20, 20].map((position) => ({
          workflowId: position < 0 ? id : '00000000-0000-4000-8000-000000000011',
          versionId: id,
          ...(delayedInvoke ? { inlineForm: prompt } : {}),
          key: `action${position}`,
          label: position < 0 ? 'До создания' : 'После создания',
          target: 'entity',
          scope: 'object',
          iconOnly: false,
          icon: 'bolt',
          color: '#3b82f6',
          position,
        })),
      });
    }
    if (path === '/api/metadata/objects')
      return decoder.parse({ objects: [metadata], administrator: true, policyRevision: 1 });
    if (path === '/api/metadata/objects/WorkItem') return decoder.parse(metadata);
    if (path.endsWith('/labels'))
      return decoder.parse({ items: [{ id, label: 'Запись для выбора' }] });
    if (path === '/api/relations/draft-candidates' || path === '/api/records/WorkItem/query')
      return decoder.parse({
        items: [
          {
            objectKey: 'WorkItem',
            id,
            version: 1,
            createdBy: null,
            updatedBy: null,
            createdAt: '',
            updatedAt: '',
            deletedAt: null,
            values: { name: 'Запись для выбора', quantity: 7 },
          },
        ],
        total: 1,
        policyRevision: 1,
      });
    if (path.startsWith('/api/workflow-tasks')) {
      if (path.endsWith('/resolve')) {
        task.status = 'completed';
        task.response =
          options?.body && typeof options.body === 'object' && 'response' in options.body
            ? options.body.response
            : {};
        if (new URLSearchParams(location.search).has('typed')) {
          const reply = task.response as Record<string, unknown>;
          const record = new URLSearchParams(location.search).has('multiple-relation')
            ? Array.isArray(reply['record']) &&
              reply['record'].length === 1 &&
              reply['record'][0] === id
            : reply['record'] === id;
          if (reply['quantity'] !== 3 || !record)
            throw new Error('Typed response was not preserved');
        }
        task.completedAt = new Date().toISOString();
        return decoder.parse(task);
      }
      return decoder.parse({
        items: task.status === 'pending' && (!delayedInvoke || invoked) ? [task] : [],
      });
    }
    if (path.includes('/runs')) return decoder.parse({ items: [] });
    if (path.endsWith('/invoke') && options?.method === 'POST') {
      Object.assign(window, { workflowFixtureInvocation: () => options.body });
      return decoder.parse({
        id,
        workflowId: id,
        versionId: id,
        actorId: id,
        revision: 1,
        status: 'queued',
        transitions: 0,
        jobId: id,
        result: null,
        createdAt: new Date().toISOString(),
        finishedAt: null,
      });
    }
    if (path.endsWith('/publish')) {
      if (publicationFailure)
        throw new ApiError(
          422,
          'VALIDATION_FAILED',
          'Workflow validation failed:\nStep "Создать запись" [create] (WorkItem): Required field \'quantity\' is missing',
          undefined,
          {
            validationMessages: [
              {
                key: 'workflowValidationRequiredField',
                values: ['Создать запись', 'create', 'WorkItem', 'quantity'],
                row: null,
                field: null,
              },
            ],
          },
        );
      saved = {
        ...saved,
        revision: saved.revision + 1,
        publishedVersionId: id,
        active: saved.publishedVersionId ? saved.active : true,
      };
      return decoder.parse(saved);
    }
    if (path.endsWith('/activation')) {
      const body = options?.body;
      if (
        !body ||
        typeof body !== 'object' ||
        !('active' in body) ||
        typeof body.active !== 'boolean' ||
        !('expected_revision' in body) ||
        body.expected_revision !== saved.revision ||
        !saved.publishedVersionId
      )
        throw new Error('Invalid activation fixture request');
      saved = { ...saved, active: body.active, revision: saved.revision + 1 };
      return decoder.parse(saved);
    }
    if (options?.method === 'POST') {
      const body = options.body;
      if (!body || typeof body !== 'object' || !('draft' in body))
        throw new Error('Unexpected fixture request');
      const draft = definitionSchema.parse(body.draft);
      const workflowId = path.split('/').at(-1)!;
      if (workflowId !== id) {
        const child = {
          ...saved,
          id: workflowId,
          active: false,
          publishedVersionId: null,
          name: draft.name,
          revision: (children.get(workflowId)?.revision ?? 0) + 1,
          draft,
        };
        children.set(workflowId, child);
        return decoder.parse(child);
      }
      saved = { ...saved, name: draft.name, revision: saved.revision + 1, draft };
      return decoder.parse(saved);
    }
    return decoder.parse(
      path === '/api/workflows'
        ? { items: [saved, ...children.values()] }
        : (children.get(path.split('/').at(-1)!) ?? saved),
    );
  },
};
const runtime = createRuntime();
runtime.cache.setQueryData(['preferences'], { version: 1, values: initialAppearance });
runtime.cache.setQueryData(['translations', initialAppearance.language], {
  locale: initialAppearance.language,
  common: {},
  entities: {},
});
const app = createApp({
  setup() {
    const mobile = provideMobileLayout(() =>
      new URLSearchParams(location.search).has('mobile') ? 'mobile' : undefined,
    );
    return () =>
      h(UApp, null, {
        default: () => [
          h(
            'nav',
            {
              'aria-label': 'Fixture navigation',
              style: 'position: fixed; bottom: 0; left: 0; z-index: 10',
            },
            [
              h(
                RouterLink,
                { to: { name: routeNames.workflows } },
                { default: () => 'Автоматизации' },
              ),
            ],
          ),
          h(RouterView, null, {
            default: ({
              Component,
              route,
            }: {
              Component: VNode;
              route: RouteLocationNormalizedLoaded;
            }) =>
              route.name === routeNames.workflowEditor
                ? h('div', { class: { 'app-shell--mobile': mobile.value } }, [
                    mobile.value
                      ? h(ShellModeSwitch, {
                          active: 'settings',
                          class: 'app-mobile-modes',
                          mobile: true,
                          settings: { name: routeNames.settings },
                        })
                      : null,
                    h('main', { class: 'app-main' }, [
                      h('header', { class: 'app-header' }),
                      h('div', { class: 'app-body' }, [
                        h('div', { class: 'app-content' }, [
                          h(SettingsShell, null, { default: () => h(Component) }),
                        ]),
                      ]),
                    ]),
                  ])
                : h(Component),
          }),
          inlineForm ? h(InlineWorkflowForms) : null,
        ],
      });
  },
});
app.use(createPinia());
app.use(VueQueryPlugin, { queryClient: runtime.cache });
runtime.install(app);
app.provide(metadataPort, new MetadataApi(http));
app.provide(recordsPort, new RecordsApi(http));
app.provide(relationsPort, new RelationsApi(http));
app.provide(workflowsPort, new WorkflowsApi(http));
app.provide(humanTasksPort, new HumanTasksApi(http));
const actor = {
  objectKey: 'User',
  id,
  version: 1,
  createdBy: null,
  updatedBy: null,
  createdAt: '',
  updatedAt: '',
  deletedAt: null,
  values: { displayName: 'Исполнитель теста' },
};
app.provide(workflowActorsPort, { list: async () => [actor], get: async () => actor });
runtime.cache.setQueryData(sessionKey, {
  authenticated: true,
  csrfToken: 'isolated-workflow-fixture',
  expiresAt: '2099-01-01T00:00:00Z',
  user: { ...actor, values: { ...actor.values, isSystemAdministrator: true } },
});
app.provide(recordActionsPort, new RecordActionsApi(http, runtime.cache));
const router = createRouter({
  history: createMemoryHistory(),
  routes: [
    ...automationRoutes,
    { path: '/', redirect: { name: routeNames.workflowEditor, params: { workflowId: id } } },
    {
      path: '/records/:objectKey',
      name: 'records',
      component: { render: () => h('div', 'Fixture record') },
    },
    {
      path: '/action-fixture',
      component: {
        render: () =>
          new URLSearchParams(location.search).has('controls')
            ? h(ActionControls, { metadata })
            : h(
                RecordActionBar,
                { objectKey: 'Test', surface: 'list' },
                { default: () => h('button', 'Создать') },
              ),
      },
    },
    {
      path: routePaths.settings,
      name: routeNames.settings,
      component: { render: () => h('div', 'Administration') },
    },
  ],
});
app.use(router);
app.use(ui);
await router.push(
  new URLSearchParams(location.search).has('actions')
    ? '/action-fixture'
    : new URLSearchParams(location.search).has('tasks')
      ? { name: routeNames.workflowTasks }
      : { name: routeNames.workflowEditor, params: { workflowId: id } },
);
await router.isReady();
app.mount('#workflow');
