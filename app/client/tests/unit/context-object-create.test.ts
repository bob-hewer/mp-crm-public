// @vitest-environment happy-dom
import { mount, flushPromises } from '@vue/test-utils';
import { ref } from 'vue';
import type * as VueRouter from 'vue-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigurationBundle } from '@platform/configuration/application/contracts';
import EntityCreatePage from '@platform/configuration/views/EntityCreatePage.vue';
import { bundle } from './fixtures';

const save = vi.fn<() => Promise<boolean>>();
const current = ref<ConfigurationBundle>(bundle);
vi.mock('@platform/configuration/application/use-configuration-draft', () => ({
  useConfigurationDraft: () => ({
    bundle: current,
    revision: ref('base'),
    loaded: { error: ref() },
    busy: ref(false),
    saveError: ref('Не удалось сохранить'),
    save,
  }),
}));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ locale: ref('ru'), t: (key: string) => key }),
}));
vi.mock('vue-router', async (original) => ({
  ...(await original<typeof VueRouter>()),
  useRouter: () => ({ push: vi.fn() }),
}));

const group = { id: 'group', label: 'Группа', kind: 'folder' as const, parentId: null };
async function submit() {
  const wrapper = mount(EntityCreatePage, {
    props: { embedded: true, navigation: { entries: [group], parentId: 'group' } },
    global: {
      stubs: {
        UInput: {
          props: ['modelValue'],
          template:
            '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
        },
        UButton: true,
        AppearancePicker: true,
        ErrorState: true,
      },
    },
  });
  const inputs = wrapper.findAll('input');
  await inputs[0]!.setValue('Concert');
  await inputs[1]!.setValue('Концерт');
  await inputs[2]!.setValue('Концерты');
  await wrapper.get('form').trigger('submit');
  await flushPromises();
  return wrapper;
}
describe('creating an object in a menu group', () => {
  beforeEach(() => {
    current.value = { ...bundle, navigation: null };
    save.mockReset();
  });

  it('publishes object and placement in a single revision', async () => {
    save.mockResolvedValue(true);
    const wrapper = await submit();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        entities: expect.arrayContaining([expect.objectContaining({ key: 'Concert' })]),
        navigation: [
          group,
          expect.objectContaining({ objectKey: 'Concert', parentId: 'group', label: 'Концерты' }),
        ],
      }),
      'base',
      { restoreOnFailure: true },
    );
    expect(wrapper.emitted('created')).toEqual([['Concert']]);
  });

  it('keeps the form open on publication failure', async () => {
    save.mockResolvedValue(false);
    const wrapper = await submit();
    expect(save).toHaveBeenCalledTimes(1);
    expect(wrapper.emitted('created')).toBeUndefined();
    expect(wrapper.find('form').exists()).toBe(true);
  });

  it('does not publish when the previously selected group is gone', async () => {
    current.value = { ...bundle, navigation: [] };
    const wrapper = await submit();
    expect(save).not.toHaveBeenCalled();
    expect(wrapper.emitted('created')).toBeUndefined();
  });
});
