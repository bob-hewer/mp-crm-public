// @vitest-environment happy-dom
import { expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import { defineComponent, h, nextTick, ref } from 'vue';
import { useVirtualContent } from '@core/ui/use-virtual-content';

it('bounds mounted contents with overscan, retains placeholder height and allows a focused item to stay mounted', async () => {
  let content!: ReturnType<typeof useVirtualContent>;
  const wrapper = mount(
    defineComponent({
      setup() {
        const root = ref<HTMLElement>();
        content = useVirtualContent(root, () => Array.from({ length: 100 }, (_, i) => String(i)), {
          estimate: () => 40,
        });
        return () =>
          h(
            'div',
            { ref: root },
            [...content.visible.value].map((key) => h('span', key)),
          );
      },
    }),
  );
  Object.defineProperty(wrapper.element, 'clientHeight', { value: 200 });
  wrapper.element.scrollTop = 400;
  await wrapper.trigger('scroll');
  await nextTick();
  expect(content.visible.value.has('0')).toBe(false);
  expect(content.visible.value.has('10')).toBe(true);
  expect(content.visible.value.size).toBeLessThanOrEqual(11);
  expect(content.height('0')).toBe(40);
  content.pin('1');
  await nextTick();
  expect(content.visible.value.has('1')).toBe(true);
  wrapper.unmount();
});

it('can retain visited table editors without rendering unvisited rows', async () => {
  let content!: ReturnType<typeof useVirtualContent>;
  const wrapper = mount(
    defineComponent({
      setup() {
        const root = ref<HTMLElement>();
        content = useVirtualContent(root, () => Array.from({ length: 100 }, (_, i) => String(i)), {
          estimate: () => 40,
          retainVisited: true,
        });
        return () =>
          h(
            'div',
            { ref: root },
            [...content.visible.value].map((key) => h('span', key)),
          );
      },
    }),
  );
  Object.defineProperty(wrapper.element, 'clientHeight', { value: 200 });
  wrapper.element.scrollTop = 800;
  await wrapper.trigger('scroll');
  expect(content.visible.value.has('0')).toBe(true);
  expect(content.visible.value.has('20')).toBe(true);
  expect(content.visible.value.has('99')).toBe(false);
  wrapper.unmount();
});
