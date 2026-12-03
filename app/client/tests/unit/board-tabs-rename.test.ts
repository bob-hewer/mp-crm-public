// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import BoardTabs from '@core/layouts/BoardTabs.vue';
vi.mock('@core/i18n/use-labels', () => ({ useLabels: () => ({ t: (key: string) => key }) }));
import { widgetAuthoringControls } from '@core/layouts/widget-drag-context';

// Keep the actual Nuxt/Reka dropdown and input focus lifecycle.
vi.mock('@iconify/vue', () => ({ Icon: { template: '<span />' }, iconLoaded: () => true }));
vi.mock('@core/ui/AppIcon.vue', () => ({ default: { template: '<span />' } }));

let view: VueWrapper | undefined;
const renameInput = 'input[aria-label="Название вкладки"]';
afterEach(async () => {
  view?.unmount();
  await flushPromises();
});

async function tabs() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<div />' } }],
  });
  await router.push('/');
  const items = ref([
    { id: 'first', label: 'Original' },
    { id: 'second', label: 'Second' },
  ]);
  const rename = vi.fn((id: string, title: string) => {
    items.value = items.value.map((item) => (item.id === id ? { ...item, label: title } : item));
    void view?.setProps({ items: items.value });
  });
  view = mount(BoardTabs, {
    attachTo: document.body,
    props: {
      items: items.value,
      modelValue: 'first',
      customize: true,
      editableIds: ['first', 'second'],
    },
    global: {
      plugins: [router],
      provide: {
        [widgetAuthoringControls as symbol]: {
          addWidget: vi.fn(),
          addTab: vi.fn(),
          reorderTab: vi.fn(),
          removeTab: vi.fn(),
          renameTab: rename,
        },
      },
    },
  });
  await flushPromises();
  return { view, rename };
}

async function openRename(view: VueWrapper, keyboard = false) {
  const trigger = view.get<HTMLButtonElement>('button[aria-label="Меню вкладки Original"]').element;
  if (keyboard) keydown(trigger, 'ArrowDown');
  else trigger.click();
  const item = () =>
    Array.from(
      document
        .getElementById(trigger.getAttribute('aria-controls') ?? '')
        ?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [],
    ).find((entry) => entry.textContent?.includes('Переименовать'));
  await expect.poll(item).toBeDefined();
  const editorWhileMenuOpen: boolean[] = [];
  const observer = new MutationObserver(() => {
    if (view.find(renameInput).exists())
      editorWhileMenuOpen.push(trigger.getAttribute('aria-expanded') === 'true');
  });
  observer.observe(view.element, { childList: true, subtree: true });
  try {
    const option = item()!;
    if (keyboard) keydown(option, 'Enter');
    else {
      option.dispatchEvent(
        new PointerEvent('pointermove', { pointerType: 'mouse', bubbles: true }),
      );
      await flushPromises();
      option.click();
    }
    await vi.waitFor(() => {
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe(view.get(renameInput).element);
    });
  } finally {
    observer.disconnect();
  }
  expect(editorWhileMenuOpen).not.toContain(true);
}

function keydown(element: HTMLElement, key: string) {
  element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

function enterName(view: VueWrapper, value: string) {
  const input = view.get<HTMLInputElement>(renameInput).element;
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  return input;
}

it.each([false, true])(
  'keeps the rename editor focused after the real menu closes (keyboard: %s)',
  async (keyboard) => {
    const { view, rename } = await tabs();
    await openRename(view, keyboard);
    const input = view.find(renameInput);
    expect(input.exists()).toBe(true);
    expect(document.activeElement).toBe(input.element);
    expect(rename).not.toHaveBeenCalled();
    keydown(enterName(view, 'Renamed'), 'Enter');
    await vi.waitFor(() => expect(rename).toHaveBeenCalledExactlyOnceWith('first', 'Renamed'));
    expect(view.get('[data-board-tab="first"]').text()).toBe('Renamed');
    expect(view.find(renameInput).exists()).toBe(false);
  },
);

it('commits on a genuine outside blur', async () => {
  const { view, rename } = await tabs();
  await openRename(view);
  enterName(view, 'Blur committed');
  (view.get('[data-board-tab="second"]').element as HTMLElement).focus();
  await vi.waitFor(() => expect(rename).toHaveBeenCalledExactlyOnceWith('first', 'Blur committed'));
  expect(view.get('[data-board-tab="first"]').text()).toBe('Blur committed');
});

it('cancels edited text on Escape without committing through the removed input blur', async () => {
  const { view, rename } = await tabs();
  await openRename(view);
  keydown(enterName(view, 'Discarded'), 'Escape');
  await expect.poll(() => view.find(renameInput).exists()).toBe(false);
  expect(rename).not.toHaveBeenCalled();
  expect(view.get('[data-board-tab="first"]').text()).toBe('Original');
});
