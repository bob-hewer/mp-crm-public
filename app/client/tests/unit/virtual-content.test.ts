// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { defineComponent, h, nextTick, ref, type Ref } from 'vue';
import { useVirtualContent } from '@core/ui/use-virtual-content';

function viewportRef(root: Ref<HTMLElement | undefined>) {
  return (element: unknown) => {
    if (!(element instanceof HTMLElement)) return;
    Object.defineProperty(element, 'clientHeight', { value: 200 });
    root.value = element;
  };
}

it('bounds mounted contents with overscan, retains placeholder height and allows a focused item to stay mounted', async () => {
  let content!: ReturnType<typeof useVirtualContent>;
  const wrapper = mount(
    defineComponent({
      setup() {
        const root = ref<HTMLElement>();
        content = useVirtualContent(root, () => Array.from({ length: 100 }, (_, i) => String(i)), {
          estimate: () => 40,
        });
        const connect = viewportRef(root);
        return () =>
          h(
            'div',
            { ref: connect },
            [...content.visible.value].map((key) => h('span', key)),
          );
      },
    }),
  );
  wrapper.element.scrollTop = 400;
  await wrapper.trigger('scroll');
  await nextTick();
  expect(content.visible.value.has('0')).toBe(false);
  expect(content.visible.value.has('10')).toBe(true);
  expect(content.visible.value.has('14')).toBe(true);
  expect(content.visible.value.size).toBeLessThanOrEqual(11);
  expect(content.height('0')).toBe(40);
  content.pin('1');
  await nextTick();
  expect(content.visible.value.has('1')).toBe(true);
  wrapper.unmount();
});

it('retains visited items until their keys are removed', async () => {
  const keys = ref(Array.from({ length: 100 }, (_, i) => String(i)));
  let content!: ReturnType<typeof useVirtualContent>;
  const wrapper = mount(
    defineComponent({
      setup() {
        const root = ref<HTMLElement>();
        content = useVirtualContent(root, () => keys.value, {
          estimate: () => 40,
          retainVisited: true,
        });
        const connect = viewportRef(root);
        return () =>
          h(
            'div',
            { ref: connect },
            [...content.visible.value].map((key) => h('span', key)),
          );
      },
    }),
  );
  wrapper.element.scrollTop = 800;
  await wrapper.trigger('scroll');
  expect(content.visible.value.has('0')).toBe(true);
  expect(content.visible.value.has('20')).toBe(true);
  expect(content.visible.value.has('99')).toBe(false);
  content.pin('0');
  keys.value = keys.value.filter((key) => key !== '0');
  await nextTick();
  expect(content.visible.value.has('0')).toBe(false);
  wrapper.unmount();
});

it('keeps keyed sizes through reordering and forgets the size of a removed record', async () => {
  const keys = ref(['a', 'b', 'c']);
  let content!: ReturnType<typeof useVirtualContent>;
  const callbacks: ResizeObserverCallback[] = [];
  class Observer {
    constructor(callback: ResizeObserverCallback) {
      callbacks.push(callback);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', Observer);
  const wrapper = mount(
    defineComponent({
      setup() {
        const root = ref<HTMLElement>();
        content = useVirtualContent(root, () => keys.value, { estimate: () => 40 });
        return () =>
          h(
            'div',
            { ref: root },
            keys.value.map((key, index) =>
              h('article', {
                key,
                'data-virtual-item': key,
                'data-virtual-index': index,
                ref: content.measure,
              }),
            ),
          );
      },
    }),
    { attachTo: document.body },
  );
  try {
    await nextTick();
    const records = wrapper.findAll('article');
    const measurements = records.map(({ element }, index) => ({
      target: element,
      borderBoxSize: [{ blockSize: [62, 44, 44][index]!, inlineSize: 200 }],
    }));
    for (const callback of callbacks)
      callback(measurements as unknown as ResizeObserverEntry[], {} as ResizeObserver);
    await new Promise<void>((done) => requestAnimationFrame(() => done()));
    await nextTick();
    expect(content.height('a')).toBe(62);
    expect(content.height('missing')).toBe(44);
    keys.value = ['c', 'a', 'b'];
    await nextTick();
    expect(content.height('a')).toBe(62);
    keys.value = ['c', 'b'];
    await nextTick();
    expect(content.height('a')).toBe(44);
  } finally {
    wrapper.unmount();
    vi.unstubAllGlobals();
  }
});
