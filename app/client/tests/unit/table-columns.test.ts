// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { defineComponent, h, ref } from 'vue';
import { useTableColumns } from '@core/records/use-table-columns';

function tableFixture(initial = ['first', 'wide', 'last']) {
  const keys = ref(initial);
  const commit = vi.fn((value: string[]) => {
    keys.value = value;
  });
  let drag!: ReturnType<typeof useTableColumns>;
  const wrapper = mount(
    defineComponent({
      setup() {
        drag = useTableColumns(keys, commit);
        return () =>
          h(
            'div',
            { class: 'table-scroll' },
            h(
              'table',
              ['thead', 'tbody'].map((section) =>
                h(
                  section,
                  h(
                    'tr',
                    drag.order.value.map((key) =>
                      h(
                        section === 'thead' ? 'th' : 'td',
                        {
                          key,
                          'data-column-key': key,
                          style:
                            drag.dragging.value === key
                              ? { transform: `translateX(${drag.offset.value}px)` }
                              : undefined,
                          onPointerdown: (event: PointerEvent) => drag.start(event, key),
                        },
                        key,
                      ),
                    ),
                  ),
                ),
              ),
            ),
          );
      },
    }),
    { attachTo: document.body },
  );
  const widths: Record<string, number> = { first: 80, wide: 400, last: 100 };
  for (const node of wrapper.findAll('th,td'))
    vi.spyOn(node.element, 'getBoundingClientRect').mockImplementation(() => {
      const key = (node.element as HTMLElement).dataset['columnKey']!;
      const index = drag.order.value.indexOf(key);
      const slot = drag.order.value.slice(0, index).reduce((sum, field) => sum + widths[field]!, 0);
      const left =
        slot + (drag.dragging.value === key ? drag.offset.value : 0) - wrapper.element.scrollLeft;
      return {
        left,
        width: widths[key]!,
        right: left + widths[key]!,
        top: 0,
        bottom: 30,
        height: 30,
        x: left,
        y: 0,
        toJSON: () => ({}),
      };
    });
  return { wrapper, keys, commit, drag };
}

it('reserves unequal-width edge slots, resists pointer jitter after movement and cancels safely', async () => {
  const { wrapper, keys, commit, drag } = tableFixture();
  await wrapper
    .get('th[data-column-key="first"]')
    .trigger('pointerdown', { button: 0, clientX: 40 });
  window.dispatchEvent(new PointerEvent('pointermove', { clientX: 279 }));
  await flushPromises();
  expect(drag.order.value).toEqual(['first', 'wide', 'last']);
  window.dispatchEvent(new PointerEvent('pointermove', { clientX: 281 }));
  await flushPromises();
  expect(drag.order.value).toEqual(['wide', 'first', 'last']);
  expect(drag.widths.value).toEqual({ first: 80, wide: 400, last: 100 });
  // The wide neighbour has moved from centre 280 to 200. Small leftward
  // pointer motion must keep the new slot, rather than continuously swap back.
  for (const clientX of [305, 304, 303, 304]) {
    window.dispatchEvent(new PointerEvent('pointermove', { clientX }));
    await flushPromises();
    expect(drag.order.value).toEqual(['wide', 'first', 'last']);
  }
  window.dispatchEvent(new PointerEvent('pointermove', { clientX: 531 }));
  await flushPromises();
  expect(drag.order.value).toEqual(['wide', 'last', 'first']);
  for (const clientX of [550, 549, 548, 549]) {
    window.dispatchEvent(new PointerEvent('pointermove', { clientX }));
    await flushPromises();
    expect(drag.order.value).toEqual(['wide', 'last', 'first']);
  }
  window.dispatchEvent(new PointerEvent('pointerup'));
  expect(commit).toHaveBeenCalledWith(['wide', 'last', 'first']);
  await wrapper
    .get('th[data-column-key="first"]')
    .trigger('pointerdown', { button: 0, clientX: 540 });
  window.dispatchEvent(new PointerEvent('pointermove', { clientX: 1 }));
  await flushPromises();
  expect(drag.order.value).toEqual(['first', 'wide', 'last']);
  window.dispatchEvent(new PointerEvent('pointercancel'));
  expect(keys.value).toEqual(['wide', 'last', 'first']);
  expect(commit).toHaveBeenCalledTimes(1);
  expect(drag.widths.value).toBeUndefined();
  expect(drag.offset.value).toBe(0);
  wrapper.unmount();
});

it('keeps the grabbed column under its pointer and animates headers and data into the freed slot', async () => {
  const { wrapper, drag } = tableFixture();
  const header = wrapper.get('th[data-column-key="wide"]');
  const value = wrapper.get('td[data-column-key="wide"]');
  const headerAnimation = vi.spyOn(header.element, 'animate');
  const valueAnimation = vi.spyOn(value.element, 'animate');
  // Grabbing near the edge retains the original pointer offset within the column.
  await wrapper
    .get('th[data-column-key="first"]')
    .trigger('pointerdown', { button: 0, clientX: 10 });
  window.dispatchEvent(new PointerEvent('pointermove', { clientX: 270 }));
  await flushPromises();
  expect(drag.order.value).toEqual(['wide', 'first', 'last']);
  expect(drag.offset.value).toBe(-140);
  expect(wrapper.get('th[data-column-key="first"]').element.getBoundingClientRect().left).toBe(260);
  expect(wrapper.get('td[data-column-key="first"]').element.getBoundingClientRect().left).toBe(260);
  expect(headerAnimation).toHaveBeenCalledWith(
    [{ transform: 'translateX(80px)' }, { transform: 'translateX(0)' }],
    expect.objectContaining({ duration: 180 }),
  );
  expect(valueAnimation).toHaveBeenCalledTimes(1);
  window.dispatchEvent(new PointerEvent('pointercancel'));
  await flushPromises();
  wrapper.unmount();
});

it('keeps a right edge insertion stable and accounts for horizontal scrolling during a drag', async () => {
  const { wrapper, drag } = tableFixture();
  await wrapper
    .get('th[data-column-key="last"]')
    .trigger('pointerdown', { button: 0, clientX: 530 });
  window.dispatchEvent(new PointerEvent('pointermove', { clientX: 270 }));
  await flushPromises();
  expect(drag.order.value).toEqual(['first', 'last', 'wide']);
  // The displaced wide column now has centre 380; moving right near the
  // original boundary must not send the source back to the right edge.
  for (const clientX of [260, 261, 262, 261]) {
    window.dispatchEvent(new PointerEvent('pointermove', { clientX }));
    await flushPromises();
    expect(drag.order.value).toEqual(['first', 'last', 'wide']);
  }
  wrapper.element.scrollLeft = 100;
  wrapper.element.dispatchEvent(new Event('scroll'));
  await flushPromises();
  expect(drag.order.value).toEqual(['first', 'wide', 'last']);
  expect(wrapper.get('th[data-column-key="last"]').element.getBoundingClientRect().left).toBe(211);
  window.dispatchEvent(new PointerEvent('pointercancel'));
  await flushPromises();
  wrapper.unmount();
});

it('does not commit a click and commits the last slot when pointerup interrupts an awaiting move', async () => {
  const { wrapper, commit, drag } = tableFixture();
  await wrapper
    .get('th[data-column-key="first"]')
    .trigger('pointerdown', { button: 0, clientX: 40 });
  window.dispatchEvent(new PointerEvent('pointermove', { clientX: 43 }));
  window.dispatchEvent(new PointerEvent('pointerup'));
  await flushPromises();
  expect(commit).not.toHaveBeenCalled();
  await wrapper
    .get('th[data-column-key="first"]')
    .trigger('pointerdown', { button: 0, clientX: 40 });
  window.dispatchEvent(new PointerEvent('pointermove', { clientX: 550 }));
  window.dispatchEvent(new PointerEvent('pointermove', { clientX: 281 }));
  window.dispatchEvent(new PointerEvent('pointerup'));
  await flushPromises();
  expect(commit).toHaveBeenCalledWith(['wide', 'first', 'last']);
  expect(drag.dragging.value).toBeUndefined();
  expect(drag.order.value).toEqual(['wide', 'first', 'last']);
  wrapper.unmount();
});
