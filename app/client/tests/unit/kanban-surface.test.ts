// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils';
import { h, nextTick } from 'vue';
import { expect, it, vi } from 'vitest';
import KanbanSurface from '@core/presentation/kanban/KanbanSurface.vue';

it('previews the column order from its header, cancels freely, and submits once on release', async () => {
  let saved: (() => void) | undefined;
  const reorder = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        saved = resolve;
      }),
  );
  const columns = ['a', 'b', 'c'].map((key) => ({ key, label: key }));
  const wrapper = mount(KanbanSurface, {
    attachTo: document.body,
    global: { stubs: { 'transition-group': false } },
    props: { columns, canReorder: true, reorder },
    slots: {
      default: ({ column, headerBindings }) =>
        h('section', { key: column.key }, [
          h('header', headerBindings, [h('span', column.label), h('button', 'Menu')]),
        ]),
    },
  });
  const rect = vi
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockImplementation(function (this: HTMLElement) {
      const index = this.parentElement ? Array.from(this.parentElement.children).indexOf(this) : 0;
      return this.tagName === 'SECTION'
        ? new DOMRect(index * 100, 0, 100, 250)
        : new DOMRect(0, 0, 300, 250);
    });
  const order = () => wrapper.findAll('span').map((node) => node.text());
  const pointer = (type: string, clientX: number) =>
    document.dispatchEvent(new PointerEvent(type, { pointerId: 1, clientX, clientY: 20 }));
  async function drag(selector: string) {
    await wrapper.get(selector).trigger('pointerdown', {
      button: 0,
      isPrimary: true,
      pointerId: 1,
      clientX: 20,
      clientY: 20,
    });
    pointer('pointermove', 250);
    await nextTick();
  }
  try {
    await drag('button');
    expect(order()).toEqual(['a', 'b', 'c']);
    await drag('span');
    expect(order()).toEqual(['b', 'c', 'a']);
    expect(reorder).not.toHaveBeenCalled();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await flushPromises();
    expect(order()).toEqual(['a', 'b', 'c']);
    await drag('span');
    pointer('pointerup', 250);
    pointer('pointerup', 250);
    await flushPromises();
    expect(reorder).toHaveBeenCalledExactlyOnceWith('a', 'c');
    expect(order()).toEqual(['b', 'c', 'a']);
    await wrapper.setProps({ columns: [columns[1]!, columns[2]!, columns[0]!] });
    expect(order()).toEqual(['b', 'c', 'a']);
    saved?.();
    await nextTick();
  } finally {
    wrapper.unmount();
    rect.mockRestore();
  }
});
