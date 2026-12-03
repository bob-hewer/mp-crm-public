// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { defineComponent } from 'vue';
import RecordPanelStack from '@core/records/views/RecordPanelStack.vue';
import type { RecordOpeningMode } from '@core/records/record-opening';
import { metadataPort, recordsPort } from '@core/runtime/ports';
import { object } from './fixtures';
import type * as RecordQueries from '@core/records/use-record-queries';
const TransitionHarness = defineComponent({
  props: ['name', 'appear'],
  emits: ['after-leave'],
  template: '<transition-stub :name="name" :appear="appear"><slot /></transition-stub>',
});
const DialogHarness = defineComponent({
  props: ['active', 'full'],
  emits: ['close', 'after-leave'],
  template: '<section v-show="active" data-dialog><slot /></section>',
});
const breadcrumbs = vi.hoisted(() => ({
  read: undefined as
    undefined | (() => Array<{ label?: string; onClick?: (event: MouseEvent) => Promise<void> }>),
}));

vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@core/records/use-record-queries', async (importOriginal) => {
  const { ref } = await import('vue');
  return {
    ...(await importOriginal<typeof RecordQueries>()),
    useObject: () => ({ data: ref({}) }),
  };
});
vi.mock('@core/i18n/use-labels', () => ({ useLabels: () => ({ entity: (key: string) => key }) }));
vi.mock('@core/shell/breadcrumbs', () => ({
  usePageBreadcrumbs: (read: typeof breadcrumbs.read) => {
    breadcrumbs.read = read;
  },
}));
vi.mock('@core/records/views/RecordWorkspace.vue', () => ({
  default: {
    props: ['recordId', 'page'],
    emits: ['interaction', 'linked', 'mode', 'back'],
    methods: { requestLeave: () => Promise.resolve(true) },
    template: `<section :data-record="recordId"><button data-discussion @click="$emit('interaction')">Discuss</button><button data-link @click="$emit('linked', 'Other', recordId === 'related' ? 'next' : 'related')">Link</button><button data-mode @click="$emit('mode', !page)">Mode</button><button data-back @click="$emit('back')">Back</button></section>`,
  },
}));
vi.mock('@core/collaboration/RecordCollaboration.vue', () => ({
  default: {
    methods: { requestLeave: () => Promise.resolve(true) },
    template: '<section data-discussion-content />',
  },
}));

function setup(full: boolean, relationMode: RecordOpeningMode = 'standard_drawer') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const view = mount(RecordPanelStack, {
    attachTo: document.body,
    props: { objectKey: 'Test', recordId: 'root', full, width: 460 },
    global: {
      stubs: { transition: TransitionHarness, RecordCardDialog: DialogHarness },
      plugins: [[VueQueryPlugin, { queryClient: client }]],
      provide: {
        [recordsPort as symbol]: {
          get: vi.fn(async (objectKey: string, id: string) => ({
            objectKey,
            id,
            version: 1,
            values: {},
            createdAt: '',
            updatedAt: '',
            createdBy: null,
            updatedBy: null,
            deletedAt: null,
          })),
        },
        [metadataPort as symbol]: {
          object: async (key: string) => {
            const metadata = object();
            return {
              ...metadata,
              key,
              ui: { ...metadata.ui, recordOpening: { relation: { view: relationMode } } },
            };
          },
          layout: async (entity: string) => ({
            formatVersion: 3,
            entity,
            kind: 'detail',
            blocks: [],
          }),
        },
      },
    },
  });
  return {
    view,
    dispose: () => {
      view.unmount();
      client.clear();
    },
  };
}

describe('record panel columns', () => {
  it('applies a refreshed opening policy to the next record without replacing the current editor', async () => {
    const { view, dispose } = setup(false);
    const editor = view.get('[data-record="root"]').element;
    await view.setProps({ modal: true });
    expect(view.get('[data-record="root"]').element).toBe(editor);
    expect(view.findComponent(DialogHarness).exists()).toBe(false);
    await view.setProps({ recordId: 'new-root' });
    expect(view.getComponent(DialogHarness).isVisible()).toBe(true);
    expect(view.get('[data-record="new-root"]').isVisible()).toBe(true);
    dispose();
  });
  it('opens a relation with the target modal policy and preserves its parent until the modal closes', async () => {
    const { view, dispose } = setup(true, 'full_modal');
    await view.get('[data-link]').trigger('click');
    await flushPromises();
    const dialog = view.findComponent(DialogHarness);
    expect(dialog.props()).toMatchObject({ active: true, full: true });
    expect(view.get('[data-record="root"]').isVisible()).toBe(true);
    expect(view.get('[data-record="root"]').element.closest('.record-stack-reserved')).toBeNull();
    await dialog.get('[data-back]').trigger('click');
    await flushPromises();
    expect(dialog.props('active')).toBe(false);
    dialog.vm.$emit('after-leave');
    await flushPromises();
    expect(view.find('[data-record="related"]').exists()).toBe(false);
    expect(view.get('[data-record="root"]').isVisible()).toBe(true);
    expect(view.emitted('close')).toBeUndefined();
    dispose();
  });
  it('removes the deleted active root and its discussion immediately, then closes the route owner', async () => {
    const { view, dispose } = setup(false);
    await view.get('[data-discussion]').trigger('click');
    await flushPromises();
    expect(view.find('[data-discussion-content]').exists()).toBe(true);
    view.vm.recordRemoved('Test', 'root');
    await flushPromises();
    expect(view.emitted('close')).toHaveLength(1);
    expect(view.find('[data-record="root"]').exists()).toBe(false);
    expect(view.find('[data-discussion-content]').exists()).toBe(false);
    dispose();
  });
  it('returns from a deleted nested card without closing a different root', async () => {
    const { view, dispose } = setup(false);
    await view.get('[data-link]').trigger('click');
    await flushPromises();
    view.vm.recordRemoved('Other', 'related');
    await flushPromises();
    expect(view.find('[data-record="related"]').exists()).toBe(false);
    expect(view.find('[data-record="root"]').exists()).toBe(true);
    expect(view.emitted('close')).toBeUndefined();
    dispose();
  });
  it('keeps another active card and discussion when an unrelated row is deleted', async () => {
    const { view, dispose } = setup(false);
    await view.get('[data-discussion]').trigger('click');
    await flushPromises();
    view.vm.recordRemoved('Test', 'other');
    view.vm.recordRemoved('Other', 'root');
    await flushPromises();
    expect(view.find('[data-record="root"]').exists()).toBe(true);
    expect(view.find('[data-discussion-content]').exists()).toBe(true);
    expect(view.emitted('close')).toBeUndefined();
    dispose();
  });
  it('keeps the root compact panel alive until the whole-column closing transition finishes', async () => {
    const { view, dispose } = setup(false);
    await view.get('[data-back]').trigger('click');
    await flushPromises();
    expect(view.emitted('close')).toBeUndefined();
    const pane = view.get('[aria-label="Карточка записи"]');
    expect(pane.element.parentElement?.getAttribute('name')).toBe('side-pane');
    view.findAllComponents(TransitionHarness)[0]!.vm.$emit('after-leave');
    await flushPromises();
    expect(view.emitted('close')).toHaveLength(1);
    dispose();
  });
  it('keeps full-card breadcrumbs in the original chain and closes all layers from the list crumb', async () => {
    const { view, dispose } = setup(true);
    await view.get('[data-link]').trigger('click');
    await flushPromises();
    await view.get('[data-record="related"] [data-mode]').trigger('click');
    await flushPromises();
    expect(breadcrumbs.read?.().map((item) => item.label)).toEqual(['Test', 'root', 'related']);
    const event = new MouseEvent('click', { cancelable: true });
    await breadcrumbs.read?.()[0]?.onClick?.(event);
    expect(event.defaultPrevented).toBe(true);
    expect(view.emitted('closeAll')).toHaveLength(1);
    await breadcrumbs.read?.()[1]?.onClick?.(new MouseEvent('click', { cancelable: true }));
    expect(breadcrumbs.read?.().map((item) => item.label)).toEqual(['Test', 'root']);
    dispose();
  });
  it('keeps the departing card mounted until its leave animation completes', async () => {
    const { view, dispose } = setup(false);
    await view.get('[data-link]').trigger('click');
    await flushPromises();
    await view.get('[data-record="related"] [data-back]').trigger('click');
    await flushPromises();
    expect(view.find('[data-record="related"]').exists()).toBe(true);
    const outgoing = view
      .findAllComponents(TransitionHarness)
      .find((item) => item.find('[data-record="related"]').exists());
    expect(outgoing).toBeDefined();
    outgoing!.vm.$emit('after-leave');
    await flushPromises();
    expect(view.find('[data-record="related"]').exists()).toBe(false);
    expect(view.find('[data-record="root"]').exists()).toBe(true);
    await view.setProps({ recordId: 'replacement' });
    expect(view.find('[data-record="root"]').exists()).toBe(true);
    expect(view.find('[data-record="replacement"]').exists()).toBe(true);
    dispose();
  });
  it('slides replacement contents without opening the existing side column again', async () => {
    const { view, dispose } = setup(true);
    await view.get('[data-link]').trigger('click');
    await flushPromises();
    await view.get('[data-record="related"] [data-link]').trigger('click');
    await flushPromises();
    let panes = view.findAll('[aria-label="Карточка записи"]');
    expect(panes[2]!.element.parentElement?.getAttribute('name')).toBe('record-switch');
    await view.get('[data-record="next"] [data-back]').trigger('click');
    await flushPromises();
    panes = view.findAll('[aria-label="Карточка записи"]');
    expect(panes[1]!.element.parentElement?.getAttribute('name')).toBe('record-switch-back');
    expect(panes[0]!.classes()).toContain('record-stack-reserved');
    await view.get('[data-record="related"] [data-back]').trigger('click');
    await flushPromises();
    expect(panes[1]!.element.parentElement?.getAttribute('name')).toBe('side-pane');
    expect(panes[0]!.classes()).not.toContain('record-stack-reserved');
    expect(panes[0]!.classes()).toContain('record-stack-layout-transition');
    dispose();
  });
  it('replaces a compact card instead of leaving it behind the discussion', async () => {
    const { view, dispose } = setup(false);
    await view.get('[data-discussion]').trigger('click');
    await flushPromises();
    expect(view.get('[aria-label="Карточка записи"]').isVisible(), view.html()).toBe(false);
    expect(view.get('[aria-label="Панель карточки"]').isVisible()).toBe(true);
    await view.get('[aria-label="Назад к карточке"]').trigger('click');
    await flushPromises();
    expect(view.get('[aria-label="Карточка записи"]').isVisible()).toBe(true);
    expect(view.get('[aria-label="Панель карточки"]').isVisible()).toBe(false);
    dispose();
  });
  it('reserves a separate column for discussion and chat beside a full card', async () => {
    const { view, dispose } = setup(true);
    await view.get('[data-discussion]').trigger('click');
    await flushPromises();
    expect(view.get('[aria-label="Карточка записи"]').classes()).toContain('record-stack-reserved');
    await view.get('[aria-label="Назад к карточке"]').trigger('click');
    await flushPromises();
    expect(view.get('[aria-label="Карточка записи"]').classes()).not.toContain(
      'record-stack-reserved',
    );
    await view.setProps({ suspended: true });
    expect(view.get('[aria-label="Карточка записи"]').classes()).toContain('record-stack-reserved');
    dispose();
  });
  it('animates a newly mounted related panel and restores the separate columns after collapse', async () => {
    const { view, dispose } = setup(true);
    await view.get('[data-link]').trigger('click');
    await flushPromises();
    const panes = view.findAll('[aria-label="Карточка записи"]');
    expect(panes).toHaveLength(2);
    expect(panes[0]!.classes()).toContain('record-stack-reserved');
    const transition = panes[1]!.element.parentElement;
    expect(transition?.getAttribute('name')).toBe('side-pane');
    expect(transition?.hasAttribute('appear')).toBe(true);
    await view.get('[data-record="related"] [data-mode]').trigger('click');
    await flushPromises();
    expect(panes[0]!.isVisible()).toBe(false);
    expect(panes[0]!.element.parentElement?.getAttribute('name')).toBe('record-switch');
    await view.get('[data-record="related"] [data-mode]').trigger('click');
    await flushPromises();
    expect(panes[0]!.isVisible()).toBe(true);
    expect(panes[0]!.element.parentElement?.getAttribute('name')).toBe('record-switch-back');
    expect(panes[0]!.classes()).toContain('record-stack-reserved');
    dispose();
  });
});
