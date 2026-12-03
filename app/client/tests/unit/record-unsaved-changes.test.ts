// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useNotificationHistory } from '@core/shell/ui-state';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { defineComponent, h, ref, toValue, type MaybeRefOrGetter, type Ref } from 'vue';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { LayoutDocument } from '@core/layouts/contracts';
import { createMemoryHistory, createRouter } from 'vue-router';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import RecordCreate from '@core/records/views/RecordCreate.vue';
import RecordWorkspace from '@core/records/views/RecordWorkspace.vue';
import RecordCardHeader from '@core/records/views/RecordCardHeader.vue';
import RecordForm from '@core/forms/RecordForm.vue';
import InlineFieldEditor from '@core/records/views/InlineFieldEditor.vue';
import UnsavedChangesDialog from '@core/forms/UnsavedChangesDialog.vue';
import { RecordsApi } from '@core/records/records-api';
import { PresentationsApi } from '@core/presentation/presentations-api';
import { RelationsApi } from '@core/relations/relations-api';
import type { IHttpClient } from '@core/http/i-http-client';
import { ApiError } from '@core/http/errors';
import { useUnsavedChanges } from '@core/forms/use-unsaved-changes';
import {
  fieldsPort,
  recordsPort,
  presentationsPort,
  metadataPort,
  relationsPort,
} from '@core/runtime/ports';
import { field, inactivePreferencePorts, object, runtime } from './fixtures';
import type { RecordEnvelope } from '@core/records/contracts';
import type * as RecordQueries from '@core/records/use-record-queries';

beforeEach(() => setActivePinia(createPinia()));

const state = vi.hoisted(() => ({
  update: vi.fn(),
  kanban: false,
  collaborationLeave: vi.fn(async () => true),
}));
// Paint ordering is exercised separately; draft tests wait for the scheduled mount.
vi.mock('@core/routing/navigation-feedback', () => ({
  navigationFeedback: () => undefined,
  navigationPaint: () => Promise.resolve(),
}));
// Collaboration has its own lazy loading and draft lifecycle; this suite owns record-field drafts.
vi.mock('@core/collaboration/RecordCollaboration.vue', async () => {
  const { defineComponent, h } = await import('vue');
  const { provideOverlayScope } = await import('@core/ui/overlay-scope');
  return {
    default: defineComponent({
      setup(_, { expose }) {
        const requestLeave = () => state.collaborationLeave();
        provideOverlayScope(false, requestLeave);
        expose({ requestLeave });
        return () => h('section');
      },
    }),
  };
});
vi.mock('@core/forms/RemoteFieldChange.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@core/records/use-record-actions', () => ({
  useRecordActions: () => ({
    busy: ref(false),
    update: state.update,
    undoChanges: new Map(),
    undo: vi.fn(),
    updateQueued: async (
      source: () => RecordEnvelope,
      values: Record<string, unknown>,
      revision: string,
    ) => state.update(source(), values, revision),
  }),
}));
vi.mock('@core/records/use-record-action-catalogue', () => ({
  useRecordActionCatalogue: () => ({ isPending: ref(false) }),
}));
vi.mock('@core/records/use-record-queries', async (importOriginal) => ({
  ...(await importOriginal<typeof RecordQueries>()),
  useRecordChanges: () => ({ data: ref(), error: ref() }),
  useObject: (key: MaybeRefOrGetter<string>) =>
    !toValue(key)
      ? { data: ref(), error: ref() }
      : {
          data: (metadataState = ref({
            ...object([field('name'), field('count', 'integer')]),
            ui: {
              ...object().ui,
              recordViews: {
                ...object().ui.recordViews,
                kanban: state.kanban
                  ? { enabled: true, statusField: 'name', createInOptions: [] }
                  : { enabled: false },
              },
            },
          })),
          error: ref(),
        },
  useRecord: () => recordState,
  useLayout: () => ({
    data: (layoutState = ref<LayoutDocument>({
      formatVersion: 3,
      entity: 'WorkItem',
      kind: 'detail',
      blocks: [
        {
          key: 'main',
          rows: [
            {
              key: 'row',
              columns: [{ key: 'count', fields: ['count'] }],
            },
          ],
        },
      ],
    })),
    error: ref(),
  }),
}));
vi.mock('@core/records/views/RecordActionBar.vue', () => ({
  default: { template: '<div data-actions><slot /></div>' },
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/Badge.vue', () => ({
  default: { template: '<span><slot /></span>' },
}));
vi.mock('@nuxt/ui/components/Tooltip.vue', () => ({
  default: { template: '<span><slot /></span>' },
}));
vi.mock('@nuxt/ui/components/Modal.vue', () => ({
  default: {
    props: ['open'],
    template: '<div v-if="open" role="dialog"><slot name="body"/><slot name="footer"/></div>',
  },
}));
vi.mock('@core/forms/PreviewFieldValue.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@core/relations/views/RelationInput.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@core/relations/views/RelationField.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
    locale: ref('en'),
    timeZone: ref('UTC'),
  }),
}));
const saved: RecordEnvelope = {
  objectKey: 'WorkItem',
  id: 'row-1',
  version: 3,
  values: { name: 'Saved', count: 5 },
  createdAt: '',
  updatedAt: '',
  createdBy: null,
  updatedBy: null,
  deletedAt: null,
};
const recordState = { data: ref(saved), error: ref<Error>() };
let metadataState: Ref<ObjectDescriptor>;
let layoutState: Ref<LayoutDocument>;
const input = defineComponent({
  props: ['input'],
  emits: ['change'],
  setup(props, { emit, slots }) {
    return () =>
      h('div', [
        h('input', {
          value: props.input,
          onInput: (event: Event) => emit('change', (event.target as HTMLInputElement).value),
        }),
        slots.trailing?.(),
      ]);
  },
});
async function routerForTest() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/:page', component: { template: '<div />' } }],
  });
  await router.push('/record');
  await router.isReady();
  return router;
}
const cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.splice(0).forEach((dispose) => dispose());
  vi.clearAllMocks();
  state.kanban = false;
  recordState.data.value = saved;
  recordState.error.value = undefined;
});
function activeEditors(wrapper: VueWrapper) {
  return wrapper
    .findAllComponents(InlineFieldEditor)
    .filter(
      (item) =>
        item.attributes('data-focused') === 'true' || item.attributes('data-dirty') === 'true',
    );
}
function activeEditor(wrapper: VueWrapper) {
  return activeEditors(wrapper)[0]!;
}
async function workspace(fullEditEnabled = true, attachTo?: Element) {
  const router = await routerForTest();
  const cache = new QueryClient();
  const wrapper = mount(RecordWorkspace, {
    attachTo,
    props: { objectKey: 'WorkItem', recordId: 'row-1', fullEditEnabled },
    global: {
      stubs: { TaskCardSchedule: true },
      plugins: [router, [VueQueryPlugin, { queryClient: cache }]],
      provide: {
        ...inactivePreferencePorts(cache),
        [recordsPort as symbol]: {},
        [metadataPort as symbol]: {
          object: async () => metadataState.value,
          layout: async () => layoutState.value,
        },
        [relationsPort as symbol]: new RelationsApi({
          async request() {
            throw new Error('No relation requests are expected for this scalar-only card');
          },
        }),
        [fieldsPort as symbol]: {
          resolve: (descriptor: Parameters<typeof runtime.resolve>[0]) => ({
            ...runtime.resolve(descriptor),
            edit: input,
          }),
        },
      },
    },
  });
  cleanup.push(() => {
    wrapper.unmount();
    cache.clear();
  });
  await flushPromises();
  const section = wrapper.get('[data-card-section="tab-0"] .record-section-heading[aria-expanded]');
  if (section.attributes('aria-expanded') === 'false') await section.trigger('click');
  return { wrapper, router };
}

describe('unsaved record lifecycle', () => {
  it('keeps record actions in shared slot before card settings and close', async () => {
    const { wrapper } = await workspace();
    metadataState.value = {
      ...metadataState.value,
      actions: { ...metadataState.value.actions, delete: true },
    };
    await flushPromises();
    const controls = wrapper.get('.record-workspace-header__record-actions');
    expect(controls.findAll('.record-workspace-header__action-slot')).toHaveLength(1);
    const slot = controls.get('.record-workspace-header__action-slot');
    expect(slot.get('[data-actions]').attributes('size')).toBe('sm');
    expect(slot.findAll('button').map((button) => button.attributes('aria-label'))).toEqual([
      'edit',
    ]);
    expect(controls.findAll('button').map((button) => button.attributes('aria-label'))).toEqual([
      'edit',
      'Настройки карточки',
      'Закрыть карточку',
    ]);
    expect(wrapper.getComponent(RecordCardHeader).props('menu')).toContainEqual(
      expect.objectContaining({ label: 'Удалить запись', disabled: false }),
    );
  });
  it('renders one configured title in the main block and follows a title-field change', async () => {
    const { wrapper } = await workspace(false);
    layoutState.value = {
      formatVersion: 4,
      entity: 'WorkItem',
      kind: 'detail',
      leftWidgets: [],
      tabs: [{ id: 'details', widgets: [] }],
      startTab: 'details',
      main: {
        id: 'main',
        kind: 'group',
        x: 0,
        y: 0,
        width: 12,
        height: 1,
        children: [
          { id: 'stored-title', kind: 'field', field: 'name', x: 0, y: 0, width: 12, height: 1 },
        ],
      },
    };
    await flushPromises();
    expect(wrapper.findAll('[data-field-key="name"]')).toHaveLength(1);
    expect(wrapper.find('.record-widget--fixed [data-field-key="name"]').exists()).toBe(true);
    recordState.data.value = { ...saved, values: { ...saved.values, summary: 'New title' } };
    metadataState.value = {
      ...metadataState.value,
      titleField: 'summary',
      fields: [...metadataState.value.fields, field('summary')],
    };
    await flushPromises();
    expect(wrapper.get('.record-title-field').attributes('data-field-key')).toBe('summary');
    expect(wrapper.get<HTMLInputElement>('.record-title-field input').element.value).toBe(
      'New title',
    );
    expect(wrapper.findAll('[data-field-key="summary"]')).toHaveLength(1);
    expect(wrapper.find('[data-field-key="name"]:not(.record-title-field)').exists()).toBe(true);
  });
  it('allows creating an untouched optional title and retains Create through failure and reset', async () => {
    const router = await routerForTest();
    const create = vi.fn().mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValue(saved);
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = mount(RecordCreate, {
      props: { objectKey: 'WorkItem' },
      global: {
        plugins: [router, [VueQueryPlugin, { queryClient: cache }]],
        provide: {
          [recordsPort as symbol]: { create, creationTitleNumber: async () => ({ number: 1 }) },
          [presentationsPort as symbol]: {},
          [fieldsPort as symbol]: {
            resolve: (descriptor: Parameters<typeof runtime.resolve>[0]) => ({
              ...runtime.resolve(descriptor),
              edit: input,
            }),
          },
        },
      },
    });
    cleanup.push(() => {
      wrapper.unmount();
      cache.clear();
    });
    await flushPromises();
    const form = wrapper.getComponent(RecordForm);
    const createButton = () => form.find('button[type="submit"]');
    expect(createButton().exists()).toBe(true);
    await flushPromises();
    await form.get('[data-field-key="name"] input').setValue('New record');
    expect(createButton().exists()).toBe(true);
    await form.get('form').trigger('submit');
    await flushPromises();
    expect(createButton().exists()).toBe(true);
    expect(form.get<HTMLInputElement>('[data-field-key="name"] input').element.value).toBe(
      'New record',
    );
    await form.get('form').trigger('submit');
    await flushPromises();
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[0]!.slice(0, 3)).toEqual([
      'WorkItem',
      'model-revision',
      { name: 'New record', count: null },
    ]);
    expect(wrapper.emitted('created')).toHaveLength(1);
    expect(createButton().exists()).toBe(true);
    await flushPromises();
    await form.get('[data-field-key="name"] input').setValue('New record');
    expect(createButton().exists()).toBe(true);
    await form.get('form').trigger('submit');
    await flushPromises();
    expect(create).toHaveBeenCalledTimes(3);
    expect(create.mock.calls[2]![3]).not.toBe(create.mock.calls[0]![3]);
  });
  it('patches a changed field on blur without a record Save button and cancels unchanged input', async () => {
    const { wrapper } = await workspace(false);
    const saveButton = () => wrapper.find('[data-actions] button[aria-label="save"]');
    expect(saveButton().exists()).toBe(false);
    const name = wrapper
      .get('.record-workspace-data [data-field-key="name"]')
      .getComponent(InlineFieldEditor);
    await name.get('input').setValue('Draft');
    expect(saveButton().exists()).toBe(false);
    state.update.mockImplementationOnce(async () => {
      const result = { ...saved, version: 4, values: { ...saved.values, name: 'Draft' } };
      recordState.data.value = result;
      return result;
    });
    await name.trigger('focusout');
    await flushPromises();
    expect(state.update).toHaveBeenCalledWith(saved, { name: 'Draft' }, 'model-revision');
    expect(saveButton().exists()).toBe(false);
    const calls = state.update.mock.calls.length;
    await name.trigger('focusout');
    expect(state.update).toHaveBeenCalledTimes(calls);
    expect(name.attributes('data-focused')).toBe('false');
  });
  it('hides full edit by default and saves a clicked field through the common versioned writer', async () => {
    const { wrapper } = await workspace(false);
    expect(wrapper.find('[data-actions] button[aria-label="edit"]').exists()).toBe(false);
    const field = wrapper.get('.record-workspace-data .record-field-shell[data-field-key="count"]');
    const editor = field.getComponent(InlineFieldEditor);
    const control = editor.get('input').element;
    expect(editor.attributes('data-focused') === 'true').toBe(false);
    await field.trigger('click');
    expect(editor.attributes('data-focused') === 'true').toBe(false);
    await field.get('input').trigger('focusin');
    expect(editor.attributes('data-focused') === 'true').toBe(true);
    expect(editor.props('quiet')).toBe(true);
    expect(editor.find('button[aria-label="save"]').exists()).toBe(false);
    expect(editor.find('button[aria-label="cancel"]').exists()).toBe(false);
    await editor.get('input').setValue('12');
    const result = { ...saved, version: 4, values: { ...saved.values, count: 12 } };
    state.update.mockImplementationOnce(async () => {
      recordState.data.value = result;
      return result;
    });
    await editor.get('input').trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(state.update).toHaveBeenCalledWith(saved, { count: 12 }, 'model-revision');
    expect(editor.attributes('data-focused') === 'true').toBe(false);
    expect(editor.get('input').element).toBe(control);
    expect(editor.get('input').element.value).toBe('12');
  });
  it('cancels invalid input with Escape, restores the same control, and does not activate on copy', async () => {
    const { wrapper } = await workspace(false);
    const field = wrapper.get('.record-workspace-data .record-field-shell[data-field-key="count"]');
    const editor = field.getComponent(InlineFieldEditor);
    await field.get('button[aria-label="copy"]').trigger('click');
    expect(editor.attributes('data-focused') === 'true').toBe(false);
    await field.get('input').trigger('focusin');
    await editor.get('input').setValue('invalid');
    await editor.get('input').trigger('keydown', { key: 'Enter' });
    expect(editor.get('[data-field-error]').text()).toBe('invalidInteger');
    expect(
      useNotificationHistory().entries.some((item) => item.description.includes('invalidInteger')),
    ).toBe(false);
    expect(editor.attributes('data-focused') === 'true').toBe(true);
    expect(state.update).not.toHaveBeenCalled();
    await editor.get('input').trigger('keydown', { key: 'Escape' });
    expect(editor.attributes('data-focused') === 'true').toBe(false);
    expect(editor.get('input').element.value).toBe('5');
    expect(await wrapper.vm.requestLeave()).toBe(true);
    await field.get('input').trigger('focusin');
    expect(editor.get('input').element.value).toBe('5');
    expect(state.update).not.toHaveBeenCalled();
  });
  it('reopens an invalid inline field section after failed Save-and-leave without losing other drafts', async () => {
    state.update.mockResolvedValue(undefined);
    const { wrapper } = await workspace(false, document.body);
    metadataState.value = {
      ...metadataState.value,
      fields: [...metadataState.value.fields, field('note')],
    };
    layoutState.value = {
      entity: 'WorkItem',
      kind: 'detail',
      formatVersion: 4,
      left: [],
      startTab: 'notes',
      tabs: [
        {
          id: 'notes',
          title: 'Notes',
          widgets: [{ id: 'note', kind: 'field', field: 'note', x: 0, y: 0, width: 12, height: 1 }],
        },
        {
          id: 'numbers',
          title: 'Numbers',
          widgets: [
            { id: 'count', kind: 'field', field: 'count', x: 0, y: 0, width: 12, height: 1 },
          ],
        },
      ],
    };
    await flushPromises();
    const sectionToggle = (id: string) =>
      wrapper.get(`[data-card-section="${id}"] .record-section-heading[aria-expanded]`);
    for (const id of ['notes', 'numbers'])
      if (sectionToggle(id).attributes('aria-expanded') !== 'true')
        await sectionToggle(id).trigger('click');
    const note = wrapper.get<HTMLInputElement>('[data-field-key="note"] input');
    const count = wrapper.get<HTMLInputElement>('[data-field-key="count"] input');
    await note.setValue('Unsaved note');
    await count.setValue('not a number');
    await sectionToggle('numbers').trigger('click');
    expect(sectionToggle('numbers').attributes('aria-expanded')).toBe('false');
    expect(count.isVisible()).toBe(false);

    const departure = wrapper.vm.requestLeave();
    await flushPromises();
    await wrapper.getComponent(UnsavedChangesDialog).findAll('button')[0]!.trigger('click');
    expect(await departure).toBe(false);
    await flushPromises();
    expect(sectionToggle('numbers').attributes('aria-expanded')).toBe('true');
    expect(count.isVisible()).toBe(true);
    expect(count.element.value).toBe('not a number');
    expect(wrapper.get('[data-field-key="count"] input').element).toBe(count.element);
    expect(sectionToggle('notes').attributes('aria-expanded')).toBe('true');
    expect(note.element.value).toBe('Unsaved note');
    expect(note.isVisible()).toBe(true);
    expect(state.update).toHaveBeenCalledExactlyOnceWith(
      saved,
      { note: 'Unsaved note' },
      'model-revision',
    );
    expect(wrapper.findComponent(RecordForm).exists()).toBe(false);
  });
  it('keeps a failed inline save editable and retries on Enter without losing the draft', async () => {
    const { wrapper } = await workspace(false);
    await wrapper.get('.record-workspace-data [data-field-key="name"] input').trigger('focusin');
    const editor = activeEditor(wrapper);
    await editor.get('input').setValue('Draft');
    state.update.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ ...saved, version: 4 });
    await editor.get('input').trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(editor.attributes('data-focused') === 'true').toBe(true);
    expect(editor.get('input').element.value).toBe('Draft');
    await editor.get('input').trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(state.update).toHaveBeenCalledTimes(2);
    expect(editor.attributes('data-focused') === 'true').toBe(false);
  });
  it('blocks duplicate pending and blur saves while allowing an explicit retry after failure', async () => {
    const { wrapper } = await workspace(false);
    await wrapper.get('.record-workspace-data [data-field-key="name"] input').trigger('focusin');
    await expect.poll(() => activeEditors(wrapper).length).toBe(1);
    const editor = activeEditor(wrapper);
    await editor.get('input').setValue('Draft');
    let finish: (() => void) | undefined;
    state.update
      .mockImplementationOnce(
        () =>
          new Promise<undefined>((resolve) => {
            finish = () => resolve(undefined);
          }),
      )
      .mockResolvedValueOnce({ ...saved, version: 4 });
    await editor.get('input').trigger('keydown', { key: 'Enter' });
    await expect.poll(() => finish).toBeTypeOf('function');
    await editor.get('input').trigger('keydown', { key: 'Enter' });
    await editor.get('input').trigger('focusout');
    await flushPromises();
    expect(state.update).toHaveBeenCalledTimes(1);
    expect(finish).toBeTypeOf('function');
    finish!();
    await flushPromises();
    await editor.get('input').trigger('focusout');
    await flushPromises();
    expect(state.update).toHaveBeenCalledTimes(1);
    expect(editor.get('input').element.value).toBe('Draft');
    await editor.get('input').trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(state.update).toHaveBeenCalledTimes(2);
    expect(state.update.mock.calls[1]).toEqual(state.update.mock.calls[0]);
  });
  it.each(['B', 'original'])(
    'keeps %s input and focus when an earlier queued save succeeds',
    async (next) => {
      const later = next === 'original' ? String(saved.values.name) : next;
      const { wrapper } = await workspace(false);
      await wrapper.get('.record-workspace-data [data-field-key="name"] input').trigger('focusin');
      await expect.poll(() => activeEditors(wrapper).length).toBe(1);
      const editor = activeEditor(wrapper);
      await editor.get('input').setValue('A');
      let finish!: (record: RecordEnvelope) => void;
      state.update.mockImplementationOnce(
        () =>
          new Promise<RecordEnvelope>((resolve) => {
            finish = resolve;
          }),
      );
      await editor.get('input').trigger('keydown', { key: 'Enter' });
      await expect.poll(() => finish).toBeTypeOf('function');
      await editor.get('input').setValue(later);
      const accepted = { ...saved, version: 4, values: { ...saved.values, name: 'A' } };
      recordState.data.value = accepted;
      finish(accepted);
      await flushPromises();
      expect(editor.get('input').element.value).toBe(later);
      expect(editor.attributes('data-focused')).toBe('true');
      expect(state.update).toHaveBeenCalledTimes(1);
      state.update.mockImplementationOnce(async () => {
        const result = { ...accepted, version: 5, values: { ...accepted.values, name: later } };
        recordState.data.value = result;
        return result;
      });
      await editor.get('input').trigger('keydown', { key: 'Enter' });
      await flushPromises();
      expect(state.update).toHaveBeenLastCalledWith(accepted, { name: later }, 'model-revision');
      expect(state.update).toHaveBeenCalledTimes(2);
      expect(editor.get('input').element.value).toBe(later);
      expect(await wrapper.vm.requestLeave()).toBe(true);
    },
  );
  it('consults the comment draft guard before closing a compact record', async () => {
    const { wrapper } = await workspace();
    state.collaborationLeave.mockResolvedValueOnce(false);
    expect(await wrapper.vm.requestLeave()).toBe(false);
    expect(state.collaborationLeave).toHaveBeenCalledOnce();
    expect(await wrapper.vm.requestLeave()).toBe(true);
    expect(state.collaborationLeave).toHaveBeenCalledTimes(2);
  });
  it('retains invalid raw input through model refresh and layout unmount/remount', async () => {
    const { wrapper } = await workspace();
    await wrapper.get('.record-workspace-data [data-field-key="count"] input').trigger('focusin');
    await activeEditor(wrapper).get('input').setValue('not a number');
    metadataState.value = { ...metadataState.value, modelRevision: 'new-model' };
    const layout = layoutState.value;
    layoutState.value = { ...layout, blocks: [{ key: 'empty', rows: [] }] };
    await flushPromises();
    expect(Boolean(activeEditors(wrapper).length)).toBe(false);
    layoutState.value = layout;
    await flushPromises();
    expect(activeEditor(wrapper).get('input').element.value).toBe('not a number');
    await wrapper.get('[data-actions] button[aria-label="edit"]').trigger('click');
    const form = wrapper.getComponent(RecordForm);
    expect(form.findAll('input')[1]!.element.value).toBe('not a number');
    await form.get('form').trigger('submit');
    expect(state.update).not.toHaveBeenCalled();
    await form.findAll('input')[1]!.setValue('12');
    state.update.mockResolvedValue({ ...saved, version: 4 });
    await form.get('form').trigger('submit');
    expect(state.update).toHaveBeenCalledWith(
      saved,
      { count: 12 },
      'new-model',
      true,
      undefined,
      undefined,
      { errorMode: 'throw' },
    );
  });

  it.each(['removed', 'type', 'readonly'])(
    'keeps a %s field draft as an explicit conflict',
    async (change) => {
      const { wrapper } = await workspace();
      await wrapper.get('.record-workspace-data [data-field-key="name"] input').trigger('focusin');
      await activeEditor(wrapper).get('input').setValue('123');
      const changedFields =
        change === 'removed'
          ? [field('count', 'integer')]
          : [
              field(
                'name',
                change === 'type' ? 'integer' : 'string',
                change === 'readonly' ? { editability: 'read_only', uiEditable: false } : {},
              ),
              field('count', 'integer'),
            ];
      metadataState.value = { ...object(changedFields), modelRevision: 'new-model' };
      await flushPromises();
      expect(useNotificationHistory().entries.at(0)?.description).toContain('draftFieldChanged');
      const visibleContent = wrapper.element.cloneNode(true) as HTMLElement;
      for (const description of visibleContent.querySelectorAll('.sr-only')) description.remove();
      expect(visibleContent.textContent).not.toContain('draftFieldChanged');
      expect(visibleContent.textContent).toContain('123');
      await wrapper.get('[data-actions] button[aria-label="edit"]').trigger('click');
      const form = wrapper.getComponent(RecordForm);
      await form.get('form').trigger('submit');
      expect(state.update).not.toHaveBeenCalled();
      expect(form.text()).toContain('123');
      await form
        .findAll('button')
        .find((button) => button.text() === 'discardFieldDraft')!
        .trigger('click');
      expect(form.text()).not.toContain('draftFieldChanged');
    },
  );
  it('preserves raw inline input across background data and transient read errors', async () => {
    const { wrapper } = await workspace();
    await wrapper.get('.record-workspace-data [data-field-key="name"] input').trigger('focusin');
    const editor = activeEditor(wrapper);
    await editor.get('input').setValue('Local draft');
    recordState.data.value = {
      ...saved,
      version: 4,
      values: { ...saved.values, name: 'Remote change' },
    };
    await flushPromises();
    expect(activeEditor(wrapper).element).toBe(editor.element);
    expect(editor.get('input').element.value).toBe('Local draft');
    recordState.error.value = new ApiError(503, 'UNAVAILABLE', 'Refresh failed');
    await flushPromises();
    expect(activeEditor(wrapper).element).toBe(editor.element);
    expect(editor.get('input').element.value).toBe('Local draft');
    recordState.error.value = new ApiError(403, 'AUTHORIZATION_DENIED', 'Access revoked');
    await flushPromises();
    expect(Boolean(activeEditors(wrapper).length)).toBe(false);
  });

  it('keeps full-form input and the original concurrency version during a background refresh', async () => {
    const { wrapper } = await workspace();
    await wrapper.get('[data-actions] button[aria-label="edit"]').trigger('click');
    const form = wrapper.getComponent(RecordForm);
    await form.findAll('input')[0]!.setValue('My draft');
    recordState.data.value = { ...saved, version: 4, values: { name: 'Other user', count: 8 } };
    await flushPromises();
    expect(form.findAll('input').map((item) => item.element.value)).toEqual(['My draft', '5']);
    expect(state.update).not.toHaveBeenCalled();
    state.update.mockResolvedValue(undefined);
    await form.get('form').trigger('submit');
    await flushPromises();
    expect(state.update).toHaveBeenCalledWith(
      saved,
      { name: 'My draft' },
      'model-revision',
      true,
      undefined,
      undefined,
      { errorMode: 'throw' },
    );
    expect(form.findAll('input')[0]!.element.value).toBe('My draft');
  });

  it('transfers multiple inline drafts, including invalid raw input, into the full form', async () => {
    const { wrapper } = await workspace();
    await wrapper.get('.record-workspace-data [data-field-key="name"] input').trigger('focusin');
    await wrapper.get('.record-workspace-data [data-field-key="count"] input').trigger('focusin');
    const inline = activeEditors(wrapper);
    await inline[0]!.get('input').setValue('Draft');
    await inline[1]!.get('input').setValue('not a number');
    await wrapper.get('[data-actions] button[aria-label="edit"]').trigger('click');
    expect(wrapper.findComponent(UnsavedChangesDialog).props('open')).toBe(false);
    const form = wrapper.getComponent(RecordForm);
    expect(form.findAll('input').map((item) => item.element.value)).toEqual([
      'Draft',
      'not a number',
    ]);
    await form.get('form').trigger('submit');
    expect(state.update).not.toHaveBeenCalled();
    await form.findAll('input')[1]!.setValue('0');
    state.update.mockResolvedValue({ ...saved, version: 4, values: { name: 'Draft', count: 0 } });
    await form.get('form').trigger('submit');
    await flushPromises();
    expect(state.update).toHaveBeenCalledWith(
      saved,
      { name: 'Draft', count: 0 },
      'model-revision',
      true,
      undefined,
      undefined,
      { errorMode: 'throw' },
    );
  });

  it('flushes a CRM field edit before navigation without a confirmation dialog', async () => {
    const { wrapper, router } = await workspace();
    state.update.mockImplementationOnce(async () => {
      const result = { ...saved, version: 4, values: { ...saved.values, count: 12 } };
      recordState.data.value = result;
      return result;
    });
    const input = wrapper.get('.record-workspace-data [data-field-key="count"] input');
    await input.trigger('focusin');
    await input.setValue('12');
    await router.push('/other');
    expect(state.update).toHaveBeenCalledWith(saved, { count: 12 }, 'model-revision');
    expect(state.update).toHaveBeenCalledTimes(1);
    expect(router.currentRoute.value.path).toBe('/other');
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
  });
  it('cancels departure, preserves a failed save and allows discard without saving', async () => {
    const { wrapper, router } = await workspace();
    state.update.mockResolvedValue(undefined);
    await wrapper.get('.record-workspace-data [data-field-key="name"] input').trigger('focusin');
    await activeEditor(wrapper).get('input').setValue('Draft');
    let navigation = router.push('/other');
    await flushPromises();
    expect(wrapper.get('[role="dialog"]').text()).toBe('ДаНетОтмена');
    await wrapper.getComponent(UnsavedChangesDialog).findAll('button')[2]!.trigger('click');
    await navigation;
    expect(router.currentRoute.value.path).toBe('/record');
    expect(activeEditor(wrapper).get('input').element.value).toBe('Draft');
    navigation = router.push('/other');
    await flushPromises();
    await wrapper.getComponent(UnsavedChangesDialog).findAll('button')[0]!.trigger('click');
    await navigation;
    expect(router.currentRoute.value.path).toBe('/record');
    expect(activeEditor(wrapper).get('input').element.value).toBe('Draft');
    navigation = router.push('/other');
    await flushPromises();
    await wrapper.getComponent(UnsavedChangesDialog).findAll('button')[1]!.trigger('click');
    await navigation;
    expect(router.currentRoute.value.path).toBe('/other');
    expect(state.update).toHaveBeenCalledTimes(2);
  });

  it('does not warn after restoring an inline value and validates the full form before departure', async () => {
    const { wrapper } = await workspace();
    await wrapper.get('.record-workspace-data [data-field-key="name"] input').trigger('focusin');
    const inline = activeEditor(wrapper);
    await inline.get('input').setValue('Draft');
    await inline.get('input').setValue('Saved');
    expect(await wrapper.vm.requestLeave()).toBe(true);
    await wrapper.get('[data-actions] button[aria-label="edit"]').trigger('click');
    const form = wrapper.getComponent(RecordForm);
    await form.findAll('input')[1]!.setValue('bad');
    const departure = wrapper.vm.requestLeave();
    await flushPromises();
    await wrapper.getComponent(UnsavedChangesDialog).findAll('button')[0]!.trigger('click');
    expect(await departure).toBe(false);
    expect(state.update).not.toHaveBeenCalled();
    expect(form.get('[data-field-error]').text()).toBe('invalidInteger');
    expect(
      useNotificationHistory().entries.some((item) => item.description.includes('invalidInteger')),
    ).toBe(false);
  });

  it('keeps creation drafts on failure and does not open the created record during a pending departure', async () => {
    const router = await routerForTest();
    const create = vi.fn().mockRejectedValueOnce(new Error('Save failed')).mockResolvedValue(saved);
    const cache = new QueryClient();
    const wrapper = mount(RecordCreate, {
      props: { objectKey: 'WorkItem' },
      global: {
        plugins: [router, [VueQueryPlugin, { queryClient: cache }]],
        provide: {
          [recordsPort as symbol]: { create, creationTitleNumber: async () => ({ number: 1 }) },
          [presentationsPort as symbol]: {},
          [fieldsPort as symbol]: {
            resolve: (descriptor: Parameters<typeof runtime.resolve>[0]) => ({
              ...runtime.resolve(descriptor),
              edit: input,
            }),
          },
        },
      },
    });
    cleanup.push(() => {
      wrapper.unmount();
      cache.clear();
    });
    await flushPromises();
    await wrapper
      .getComponent(RecordForm)
      .get('[data-field-key="name"] input')
      .setValue('New record');
    let departure = wrapper.vm.requestLeave();
    await flushPromises();
    await wrapper.getComponent(UnsavedChangesDialog).findAll('button')[0]!.trigger('click');
    expect(await departure).toBe(false);
    expect(
      wrapper.getComponent(RecordForm).get<HTMLInputElement>('[data-field-key="name"] input')
        .element.value,
    ).toBe('New record');
    departure = wrapper.vm.requestLeave();
    await flushPromises();
    await wrapper.getComponent(UnsavedChangesDialog).findAll('button')[0]!.trigger('click');
    expect(await departure).toBe(true);
    expect(create).toHaveBeenCalledTimes(2);
    expect(wrapper.emitted('created')).toBeUndefined();
  });

  it.each([false, true])(
    'reuses the wire key after a lost create response, changes it for edited payloads (kanban=%s)',
    async (kanban) => {
      state.kanban = kanban;
      const router = await routerForTest();
      const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const requests: { path: string; key: string | undefined; body: unknown }[] = [];
      let fail = true;
      const http: IHttpClient = {
        async request(path, decoder, options) {
          if (path.endsWith('/creation-title-number')) return decoder.parse({ number: 1 });
          requests.push({ path, key: options?.headers?.['Idempotency-Key'], body: options?.body });
          if (fail) throw new TypeError('Response lost after server commit');
          return decoder.parse({ ...saved, id: '00000000-0000-4000-8000-000000000001' });
        },
      };
      function openForm() {
        const wrapper = mount(RecordCreate, {
          props: { objectKey: 'WorkItem', ...(kanban ? { optionKey: 'todo' } : {}) },
          global: {
            plugins: [router, [VueQueryPlugin, { queryClient: cache }]],
            provide: {
              [recordsPort as symbol]: new RecordsApi(http),
              [presentationsPort as symbol]: new PresentationsApi(http),
              [fieldsPort as symbol]: runtime,
            },
            stubs: {
              RecordForm: {
                emits: ['save'],
                template: '<form />',
                methods: {
                  reset() {},
                  reportError() {
                    return false;
                  },
                },
              },
            },
          },
        });
        cleanup.push(() => wrapper.unmount());
        return wrapper;
      }
      cleanup.push(() => cache.clear());
      const wrapper = openForm();
      await flushPromises();
      const form = wrapper.getComponent(RecordForm);
      form.vm.$emit('save', { name: 'todo', count: 1 });
      // Double submission while awaiting the first response is ignored.
      form.vm.$emit('save', { name: 'todo', count: 1 });
      await flushPromises();
      expect(requests).toHaveLength(1);
      form.vm.$emit('save', { count: 1, name: 'todo' });
      await flushPromises();
      expect(requests[1]!.key).toBe(requests[0]!.key);
      expect(requests[0]!.key).toMatch(/^v1\.[0-9]+\.[a-f0-9]{32}$/);
      form.vm.$emit('save', { name: 'todo', count: 2 });
      await flushPromises();
      expect(requests[2]!.key).not.toBe(requests[1]!.key);
      fail = false;
      form.vm.$emit('save', { count: 2, name: 'todo' });
      await flushPromises();
      expect(requests[3]!.key).toBe(requests[2]!.key);
      expect(requests[3]!.path).toBe(
        kanban ? '/api/views/WorkItem/kanban/create' : '/api/records/WorkItem',
      );
      expect(wrapper.emitted('created')).toHaveLength(1);
      wrapper.unmount();
      const reopened = openForm();
      await flushPromises();
      reopened.getComponent(RecordForm).vm.$emit('save', { name: 'todo', count: 2 });
      await flushPromises();
      expect(requests[4]!.key).not.toBe(requests[3]!.key);
    },
  );

  it('flushes automatic edits before prompting about unsaved changes', async () => {
    const router = await routerForTest();
    let dirty = true;
    let settle!: () => void;
    let guard!: ReturnType<typeof useUnsavedChanges>;
    const save = vi.fn(async () => true);
    const wrapper = mount(
      defineComponent({
        setup() {
          guard = useUnsavedChanges({
            dirty: () => dirty,
            busy: () => dirty,
            save,
            settle: () =>
              new Promise<void>((done) => {
                settle = () => {
                  dirty = false;
                  done();
                };
              }),
          });
          return () => h('div');
        },
      }),
      { global: { plugins: [router] } },
    );
    const departure = guard.requestLeave();
    expect(guard.open.value).toBe(false);
    expect(await guard.requestLeave()).toBe(false);
    settle();
    expect(await departure).toBe(true);
    expect(save).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('waits for save success, blocks repeated departure and removes its route guard on disposal', async () => {
    const router = await routerForTest();
    let finishSave: (value: boolean) => void = () => {};
    const save = vi.fn(
      () =>
        new Promise<boolean>((done) => {
          finishSave = done;
        }),
    );
    let guard!: ReturnType<typeof useUnsavedChanges>;
    const wrapper = mount(
      defineComponent({
        setup() {
          guard = useUnsavedChanges({ dirty: () => true, busy: () => false, save });
          return () => h('div');
        },
      }),
      { global: { plugins: [router] } },
    );
    const departure = guard.requestLeave();
    expect(await guard.requestLeave()).toBe(false);
    const saving = guard.saveAndLeave();
    guard.discard();
    guard.cancel();
    expect(guard.open.value).toBe(true);
    finishSave(true);
    await saving;
    expect(await departure).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);
    wrapper.unmount();
    await router.push('/other');
    expect(router.currentRoute.value.path).toBe('/other');
  });
});
