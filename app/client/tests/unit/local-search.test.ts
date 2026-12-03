// @vitest-environment happy-dom
import { mount } from '@vue/test-utils';
import { defineComponent, nextTick, ref } from 'vue';
import { expect, it } from 'vitest';
import LocalSearch from '@core/ui/LocalSearch.vue';

it('opens from its labeled button, retains a blurred query and restores focus on Escape', async () => {
  const host = mount(
    defineComponent({
      components: { LocalSearch },
      setup: () => ({ term: ref('') }),
      template:
        '<LocalSearch v-model="term" aria-label="Поиск задач" /><button class="other">Далее</button>',
    }),
    {
      attachTo: document.body,
      global: {
        stubs: {
          UButton: { template: '<button />' },
          UInput: {
            props: ['modelValue'],
            emits: ['update:modelValue'],
            template:
              '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
          },
        },
      },
    },
  );
  try {
    const other = host.get<HTMLButtonElement>('.other').element;
    const opener = 'button[aria-label="Поиск задач"]';
    await host.get(opener).trigger('click');
    const input = host.get('input');
    expect(document.activeElement).toBe(input.element);
    other.focus();
    await nextTick();
    expect(host.find('input').exists()).toBe(false);
    await host.get(opener).trigger('click');
    await host.get('input').setValue('demo');
    other.focus();
    await nextTick();
    const retained = host.get<HTMLInputElement>('input').element;
    expect(retained.value).toBe('demo');
    retained.focus();
    await host.get('input').trigger('keydown', { key: 'Escape' });
    expect(host.vm.term).toBe('');
    expect(document.activeElement).toBe(host.get(opener).element);
  } finally {
    host.unmount();
  }
});
