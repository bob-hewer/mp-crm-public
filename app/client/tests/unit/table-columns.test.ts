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
                          ...(section === 'thead'
                            ? {
                                ref: (element: Parameters<typeof drag.bindPointer>[1]) =>
                                  drag.bindPointer(key, element),
                              }
                            : {}),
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

function pointer(type: string, clientX = 0) {
  return new PointerEvent(type, {
    button: 0,
    isPrimary: true,
    pointerId: 1,
    pointerType: 'mouse',
    bubbles: true,
    cancelable: true,
    clientX,
  });
}

it('reserves unequal-width edge slots, resists pointer jitter after movement and cancels safely', async () => {
  const { wrapper, keys, commit, drag } = tableFixture();
  await flushPromises();
  wrapper.get('th[data-column-key="first"]').element.dispatchEvent(pointer('pointerdown', 40));
  document.body.dispatchEvent(pointer('pointermove', 279));
  await flushPromises();
  expect(drag.order.value).toEqual(['first', 'wide', 'last']);
  document.body.dispatchEvent(pointer('pointermove', 281));
  await flushPromises();
  expect(drag.order.value).toEqual(['wide', 'first', 'last']);
  expect(drag.widths.value).toEqual({ first: 80, wide: 400, last: 100 });
  // The wide neighbour has moved from centre 280 to 200. Small leftward
  // pointer motion must keep the new slot, rather than continuously swap back.
  for (const clientX of [305, 304, 303, 304]) {
    document.body.dispatchEvent(pointer('pointermove', clientX));
    await flushPromises();
    expect(drag.order.value).toEqual(['wide', 'first', 'last']);
  }
  document.body.dispatchEvent(pointer('pointermove', 531));
  await flushPromises();
  expect(drag.order.value).toEqual(['wide', 'last', 'first']);
  for (const clientX of [550, 549, 548, 549]) {
    document.body.dispatchEvent(pointer('pointermove', clientX));
    await flushPromises();
    expect(drag.order.value).toEqual(['wide', 'last', 'first']);
  }
  document.body.dispatchEvent(pointer('pointerup'));
  expect(commit).toHaveBeenCalledWith(['wide', 'last', 'first']);
  document.body.dispatchEvent(pointer('pointerup'));
  await flushPromises();
  wrapper.get('th[data-column-key="first"]').element.dispatchEvent(pointer('pointerdown', 540));
  document.body.dispatchEvent(pointer('pointermove', 1));
  await flushPromises();
  expect(drag.order.value).toEqual(['first', 'wide', 'last']);
  document.body.dispatchEvent(pointer('pointercancel'));
  expect(keys.value).toEqual(['wide', 'last', 'first']);
  expect(commit).toHaveBeenCalledTimes(1);
  expect(drag.widths.value).toBeUndefined();
  expect(drag.offset.value).toBe(0);
  wrapper.unmount();
});

it('keeps the grabbed column under its pointer and animates headers and data into the freed slot', async () => {
  const { wrapper, drag } = tableFixture();
  await flushPromises();
  const header = wrapper.get('th[data-column-key="wide"]');
  const value = wrapper.get('td[data-column-key="wide"]');
  const headerAnimation = vi.spyOn(header.element, 'animate');
  const valueAnimation = vi.spyOn(value.element, 'animate');
  // Grabbing near the edge retains the original pointer offset within the column.
  wrapper.get('th[data-column-key="first"]').element.dispatchEvent(pointer('pointerdown', 10));
  document.body.dispatchEvent(pointer('pointermove', 270));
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
  document.body.dispatchEvent(pointer('pointercancel'));
  await flushPromises();
  wrapper.unmount();
});

it('keeps a right edge insertion stable and accounts for horizontal scrolling during a drag', async () => {
  const { wrapper, drag } = tableFixture();
  await flushPromises();
  wrapper.get('th[data-column-key="last"]').element.dispatchEvent(pointer('pointerdown', 530));
  document.body.dispatchEvent(pointer('pointermove', 270));
  await flushPromises();
  expect(drag.order.value).toEqual(['first', 'last', 'wide']);
  // The displaced wide column now has centre 380; moving right near the
  // original boundary must not send the source back to the right edge.
  for (const clientX of [260, 261, 262, 261]) {
    document.body.dispatchEvent(pointer('pointermove', clientX));
    await flushPromises();
    expect(drag.order.value).toEqual(['first', 'last', 'wide']);
  }
  wrapper.element.scrollLeft = 119;
  wrapper.element.dispatchEvent(new Event('scroll'));
  await flushPromises();
  expect(drag.order.value).toEqual(['first', 'last', 'wide']);
  wrapper.element.scrollLeft = 120;
  wrapper.element.dispatchEvent(new Event('scroll'));
  await flushPromises();
  expect(drag.order.value).toEqual(['first', 'wide', 'last']);
  expect(wrapper.get('th[data-column-key="last"]').element.getBoundingClientRect().left).toBe(211);
  document.body.dispatchEvent(pointer('pointercancel'));
  await flushPromises();
  wrapper.unmount();
});

it('does not commit a click and commits the last slot when pointerup interrupts an awaiting move', async () => {
  const { wrapper, commit, drag } = tableFixture();
  await flushPromises();
  wrapper.get('th[data-column-key="first"]').element.dispatchEvent(pointer('pointerdown', 40));
  document.body.dispatchEvent(pointer('pointermove', 43));
  document.body.dispatchEvent(pointer('pointerup'));
  await flushPromises();
  expect(commit).not.toHaveBeenCalled();
  wrapper.get('th[data-column-key="first"]').element.dispatchEvent(pointer('pointerdown', 40));
  document.body.dispatchEvent(pointer('pointermove', 550));
  document.body.dispatchEvent(pointer('pointermove', 281));
  document.body.dispatchEvent(pointer('pointerup'));
  await flushPromises();
  expect(commit).toHaveBeenCalledWith(['wide', 'first', 'last']);
  expect(drag.dragging.value).toBeUndefined();
  expect(drag.order.value).toEqual(['wide', 'first', 'last']);
  wrapper.unmount();
});
