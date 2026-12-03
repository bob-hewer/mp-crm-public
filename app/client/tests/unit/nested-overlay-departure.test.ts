// @vitest-environment happy-dom
import { afterEach, expect, it } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import { useUnsavedChanges } from '@core/forms/use-unsaved-changes';
import { provideOverlayScope } from '@core/ui/overlay-scope';

const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).forEach((dispose) => dispose()));

async function nestedEditor() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/first', name: 'first', component: { template: '<div />' } },
      { path: '/second', name: 'second', component: { template: '<div />' } },
    ],
  });
  await router.push('/first');
  let parent!: ReturnType<typeof useUnsavedChanges>;
  let child!: ReturnType<typeof useUnsavedChanges>;
  let drawer!: ReturnType<typeof provideOverlayScope>;
  const Child = defineComponent({
    setup() {
      child = useUnsavedChanges({ dirty: () => true, busy: () => false, save: async () => true });
      const draft = ref('Дочерний черновик');
      return () => h('input', { value: draft.value });
    },
  });
  const Drawer = defineComponent({
    setup() {
      drawer = provideOverlayScope(true);
      return () => h(Child);
    },
  });
  const Parent = defineComponent({
    setup() {
      parent = useUnsavedChanges({ dirty: () => false, busy: () => false, save: async () => true });
      return () => h('section', [h('output', 'Сохранённый фильтр'), h(Drawer)]);
    },
  });
  const view = mount(Parent, { global: { plugins: [router] } });
  cleanup.push(() => view.unmount());
  return { router, view, parent, child, drawer };
}

it('an explicit parent departure checks the child draft and cancellation retains both editors', async () => {
  const { view, parent, child, drawer } = await nestedEditor();
  const input = view.get('input').element;
  const departure = parent.requestLeave();
  await flushPromises();
  expect(child.open.value).toBe(true);
  expect(parent.open.value).toBe(false);
  expect(drawer.suspended.value).toBe(false);
  child.cancel();
  expect(await departure).toBe(false);
  expect(view.get('input').element).toBe(input);
  expect(view.get('input').element.value).toBe('Дочерний черновик');
  expect(view.get('output').text()).toBe('Сохранённый фильтр');
});

it('router departure asks about each native draft once without repeating the child through its parent', async () => {
  const { router, child } = await nestedEditor();
  const navigation = router.push('/second');
  await flushPromises();
  expect(child.open.value).toBe(true);
  child.discard();
  await flushPromises();
  expect(child.open.value).toBe(false);
  await navigation;
  expect(router.currentRoute.value.path).toBe('/second');
});
