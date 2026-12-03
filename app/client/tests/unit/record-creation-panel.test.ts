// @vitest-environment happy-dom
import { expect, it } from 'vitest';
import { defineComponent, h } from 'vue';
import { mount } from '@vue/test-utils';
import { provideRecordCreationPanel } from '@core/records/use-record-creation-panel';

it('retains the parent draft and its presentation when a nested creation is dismissed', async () => {
  let panel!: ReturnType<typeof provideRecordCreationPanel>;
  const wrapper = mount(
    defineComponent({
      setup() {
        panel = provideRecordCreationPanel();
        return () => h('div');
      },
    }),
  );
  const parentResult = panel.open('Order', { name: 'Unsaved order' });
  const parent = panel.current.value!;
  parent.full = true;
  const childResult = panel.open('Contact', { name: 'New contact' });
  expect(panel.drafts.value).toHaveLength(2);
  panel.finish(panel.current.value!.id);
  expect(await childResult).toBeUndefined();
  expect(panel.current.value).toBe(parent);
  expect(parent.full).toBe(true);
  expect(parent.values).toEqual({ name: 'Unsaved order' });
  wrapper.unmount();
  expect(await parentResult).toBeUndefined();
});
