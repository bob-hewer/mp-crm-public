import { optimisticCardColor } from '@core/presentation/kanban/optimistic-move';
// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { defineComponent, h, nextTick } from 'vue';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import KanbanColumn from '@core/presentation/kanban/KanbanColumn.vue';
import { useKanbanDrag } from '@core/presentation/kanban/use-kanban-drag';
import { presentationsPort } from '@core/runtime/ports';
import { object, field } from './fixtures';
import type { RecordEnvelope } from '@core/records/contracts';
vi.mock('@core/i18n/use-labels', () => ({ useLabels: () => ({ t: (s: string) => s }) }));
vi.mock('@nuxt/ui/components/Button.vue', () => ({ default: { template: '<button />' } }));
const record = (id: string, status?: string): RecordEnvelope => ({
  objectKey: 'WorkItem',
  id,
  version: 1,
  values: { name: id, ...(status ? { status } : {}) },
  createdBy: null,
  updatedBy: null,
  createdAt: '',
  updatedAt: '',
  deletedAt: null,
});
const wrappers: ReturnType<typeof mount>[] = [];
afterEach(() => {
  wrappers.forEach((w) => w.unmount());
  wrappers.length = 0;
  vi.restoreAllMocks();
});
async function setup() {
  const commit = vi.fn();
  const media = window.matchMedia('(prefers-reduced-motion: reduce)');
  Object.defineProperty(media, 'matches', { value: true, configurable: true });
  vi.spyOn(window, 'matchMedia').mockReturnValue(media);
  const metadata = object([field('status')]);
  metadata.ui.recordViews.kanban = { enabled: true, statusField: 'status', createInOptions: [] };
  metadata.actions['update'] = true;
  metadata.fields[0]!.uiEditable = true;
  vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.parentElement ? Array.from(this.parentElement.children).indexOf(this) * 100 : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(80);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    return new DOMRect(0, this.hasAttribute('data-kanban-record') ? this.offsetTop : 0, 300, 80);
  });
  const wrapper = mount(
    defineComponent({
      setup() {
        const drag = useKanbanDrag(commit);
        return () =>
          h(
            'section',
            { class: 'kanban-board' },
            ['todo', 'done', 'locked'].map((option) =>
              h(KanbanColumn, {
                metadata,
                active: true,
                boardUpdatedAt: 1,
                column: {
                  kind: 'option',
                  optionKey: option,
                  label: option,
                  count: 3,
                  canDrop: option !== 'locked',
                  canCreate: false,
                },
                layout: { formatVersion: 3, entity: 'WorkItem', kind: 'kanban', fields: [] },
                filters: [],
                dragging: drag.dragging.value?.record,
                dropSlot: drag.slot.value,
                onDrag: drag.start,
              }),
            ),
          );
      },
    }),
    {
      attachTo: document.body,
      global: {
        stubs: { RecordActionMenu: true },
        plugins: [
          [
            VueQueryPlugin,
            { queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
          ],
        ],
        provide: {
          [presentationsPort as symbol]: {
            board: async () => ({
              pages: ['todo', 'done', 'locked'].map((option) => ({
                optionKey: option,
                items: (option === 'todo' ? ['a', 'b', 'c'] : option === 'done' ? ['d'] : []).map(
                  (id) => record(id, option),
                ),
                hasMore: false,
                offset: 0,
              })),
            }),
            cards: async (_: string, option: string) => ({
              items: (option === 'todo' ? ['a', 'b', 'c'] : option === 'done' ? ['d'] : []).map(
                (id) => record(id, option),
              ),
              hasMore: false,
              offset: 0,
            }),
          },
        },
      },
    },
  );
  wrappers.push(wrapper);
  await flushPromises();
  await new Promise((resolve) => setTimeout(resolve, 10));
  await flushPromises();
  let hit: Element | null = null;
  let pointerY = 0;
  vi.spyOn(document, 'elementFromPoint').mockImplementation(() => hit);
  async function move(y: number, option: string | null = 'todo') {
    pointerY = y;
    hit = option ? wrapper.find(`[data-kanban-option="${option}"]`).element : null;
    document.dispatchEvent(
      new PointerEvent('pointermove', { pointerId: 1, clientX: 20, clientY: y, cancelable: true }),
    );
    await nextTick();
  }
  async function lift(id: string) {
    const node = wrapper.find(`[data-kanban-record="${id}"]`);
    const y = (node.element as HTMLElement).offsetTop + 20;
    await node.trigger('pointerdown', {
      button: 0,
      isPrimary: true,
      pointerId: 1,
      clientX: 20,
      clientY: y,
    });
    await move(y + 6, id === 'd' ? 'done' : 'todo');
  }
  async function release() {
    document.dispatchEvent(
      new PointerEvent('pointerup', { pointerId: 1, clientX: 20, clientY: pointerY }),
    );
    await flushPromises();
  }
  return { wrapper, commit, move, lift, release };
}
it('takes the source out of the list and reserves exactly one slot at pickup', async () => {
  const { wrapper, lift } = await setup();
  await lift('b');
  expect(wrapper.find('[data-kanban-record="b"]').exists()).toBe(false);
  expect(wrapper.findAll('.kanban-drop-space')).toHaveLength(1);
  expect(
    wrapper
      .find('.kanban-drop-space')
      .element.nextElementSibling?.getAttribute('data-kanban-record'),
  ).toBe('c');
  expect(document.querySelectorAll('.drag-ghost')).toHaveLength(1);
});
it('uses neighbouring card centres, keeping the slot stable while the pointer stays inside it', async () => {
  const { wrapper, lift, move, release, commit } = await setup();
  await lift('c');
  await move(110);
  const slot = wrapper.findComponent(KanbanColumn).props('dropSlot');
  for (let i = 0; i < 5; i++) await move(110);
  expect(wrapper.findComponent(KanbanColumn).props('dropSlot')).toBe(slot);
  expect(wrapper.findAll('.kanban-drop-space')).toHaveLength(1);
  expect(
    wrapper
      .find('.kanban-drop-space')
      .element.nextElementSibling?.getAttribute('data-kanban-record'),
  ).toBe('b');
  await release();
  expect(commit).toHaveBeenCalledWith(
    'todo',
    { kind: 'before', recordId: 'b' },
    expect.objectContaining({ id: 'c' }),
  );
  expect(document.querySelector('.drag-ghost')).toBeNull();
});
it('does not append a false extra position or mutate when the last card is dragged farther down', async () => {
  const { wrapper, lift, move, release, commit } = await setup();
  await lift('c');
  await move(500);
  expect(wrapper.findAll('.kanban-drop-space')).toHaveLength(1);
  expect(
    wrapper
      .find('.kanban-drop-space')
      .element.previousElementSibling?.getAttribute('data-kanban-record'),
  ).toBe('b');
  await release();
  expect(commit).not.toHaveBeenCalled();
});
it('closes the source gap and opens exactly one target slot across columns', async () => {
  const { wrapper, lift, move, release, commit } = await setup();
  await lift('b');
  await move(10, 'done');
  expect(wrapper.find('[data-kanban-option="todo"] .kanban-drop-space').exists()).toBe(false);
  expect(
    wrapper
      .find('[data-kanban-option="done"] .kanban-drop-space')
      .element.nextElementSibling?.getAttribute('data-kanban-record'),
  ).toBe('d');
  await release();
  expect(commit).toHaveBeenCalledWith(
    'done',
    { kind: 'before', recordId: 'd' },
    expect.objectContaining({ id: 'b' }),
  );
});
it('rejects forbidden or outside drops locally and restores the original order', async () => {
  const { wrapper, lift, move, release, commit } = await setup();
  for (const option of ['locked', null]) {
    await lift('b');
    await move(10, option);
    expect(wrapper.find('.kanban-drop-space').exists()).toBe(false);
    expect(document.documentElement.dataset['dragCursor']).toBe('not-allowed');
    await release();
    expect(
      wrapper
        .findAll('[data-kanban-option="todo"] [data-kanban-record]')
        .map((node) => node.attributes('data-kanban-record')),
    ).toEqual(['a', 'b', 'c']);
  }
  expect(commit).not.toHaveBeenCalled();
});
it('Escape cancels without mutation and clears the ghost and cursor', async () => {
  const { wrapper, lift, move, commit } = await setup();
  await lift('a');
  await move(10, 'done');
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  await flushPromises();
  expect(commit).not.toHaveBeenCalled();
  expect(wrapper.findAll('.kanban-drop-space')).toHaveLength(0);
  expect(document.querySelector('.drag-ghost')).toBeNull();
  expect(document.documentElement.dataset['dragCursor']).toBeUndefined();
});

it('reopens the original slot before the rejected ghost finishes flying home', async () => {
  const { wrapper, lift, move, release, commit } = await setup();
  await lift('b');
  await move(10, 'locked');
  const media = window.matchMedia('(prefers-reduced-motion: reduce)');
  Object.defineProperty(media, 'matches', { value: false });
  let land!: () => void;
  const finished = new Promise<void>((resolve) => {
    land = resolve;
  });
  const ghost = document.querySelector<HTMLElement>('.drag-ghost')!;
  const animation = new Animation();
  Object.defineProperty(animation, 'finished', { value: finished });
  const animate = vi.spyOn(ghost, 'animate').mockReturnValue(animation);
  await release();
  expect(animate).toHaveBeenCalled();
  expect(
    wrapper
      .find('.kanban-drop-space')
      .element.nextElementSibling?.getAttribute('data-kanban-record'),
  ).toBe('c');
  expect(wrapper.find('[data-kanban-record="b"]').exists()).toBe(false);
  expect(ghost.isConnected).toBe(true);
  land();
  await flushPromises();
  expect(ghost.isConnected).toBe(false);
  expect(wrapper.find('[data-kanban-record="b"]').exists()).toBe(true);
  expect(commit).not.toHaveBeenCalled();
});

it('recolors a moved card immediately from the status palette and clears missing colors', () => {
  const card = { ...record('a'), presentationColor: '#0066cc' };
  expect(optimisticCardColor(card, 'status', 'status', { color: '#008800' })).toBe('#008800');
  expect(optimisticCardColor(card, 'status', 'status', undefined)).toBeUndefined();
  expect(optimisticCardColor(card, 'status', 'status', { color: 'red' })).toBeUndefined();
  expect(optimisticCardColor(card, 'status', 'category', { color: '#008800' })).toBe('#0066cc');
  expect(optimisticCardColor(card, 'status', undefined, { color: '#008800' })).toBe('#0066cc');
});

it('accepts the next pickup while an accepted drop is still animating', async () => {
  const { lift, move, release, commit } = await setup();
  await lift('a');
  await move(10, 'done');
  const media = window.matchMedia('(prefers-reduced-motion: reduce)');
  Object.defineProperty(media, 'matches', { value: false });
  let land!: () => void;
  const animation = new Animation();
  Object.defineProperty(animation, 'finished', {
    value: new Promise<void>((resolve) => {
      land = resolve;
    }),
  });
  const ghost = document.querySelector<HTMLElement>('.drag-ghost')!;
  vi.spyOn(ghost, 'animate').mockReturnValue(animation);
  await release();
  expect(commit).toHaveBeenCalledTimes(1);
  expect(ghost.isConnected).toBe(true);
  await lift('b');
  expect(document.querySelectorAll('.drag-ghost')).toHaveLength(2);
  land();
  await flushPromises();
  // Completion of the first decoration cannot clean up the second drag.
  expect(document.querySelectorAll('.drag-ghost')).toHaveLength(1);
  expect(document.documentElement.dataset['dragCursor']).toBe('grabbing');
});
