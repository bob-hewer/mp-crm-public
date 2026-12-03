// @vitest-environment happy-dom
import { mount } from '@vue/test-utils';
import { ref } from 'vue';
import { expect, it, vi } from 'vitest';
import { factoryLabelAreas } from '@core/i18n/factory-labels';
import type { ConfigurationBundle } from '@platform/configuration/application/contracts';
import TranslationsEditor from '@platform/configuration/views/TranslationsEditor.vue';

const labels = vi.hoisted(() => ({
  language: 'en' as 'en' | 'ru',
  overrides: {} as Record<string, string>,
}));
vi.mock('@core/i18n/use-labels', async () => {
  const { factoryLabels } = await import('@core/i18n/factory-labels');
  return {
    useLabels: () => ({
      locale: ref(labels.language),
      t: (key: string) =>
        labels.overrides[key] ?? factoryLabels[labels.language].common[key] ?? key,
      entity: (key: string) => factoryLabels[labels.language].entities[key]?.singular ?? key,
    }),
  };
});
vi.mock('@nuxt/ui/components/Select.vue', () => ({
  default: {
    props: ['items', 'modelValue'],
    template: `<select :value="modelValue" @change="$emit('update:modelValue', $event.target.value)">
      <template v-for="item in items">
        <optgroup v-if="Array.isArray(item)" :label="item.find(entry => entry.type === 'label')?.label">
          <option v-for="entry in item.filter(entry => entry.type !== 'label')" :value="entry.value">{{ entry.label }}</option>
        </optgroup>
        <option v-else :value="item.value ?? item">{{ item.label ?? item }}</option>
      </template>
    </select>`,
  },
}));
vi.mock('@nuxt/ui/components/Input.vue', () => ({
  default: {
    props: ['modelValue', 'placeholder'],
    template:
      '<input :value="modelValue" :placeholder="placeholder" @input="$emit(\'update:modelValue\', $event.target.value)" />',
  },
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));

const bundle: ConfigurationBundle = {
  formatVersion: 4,
  entities: [],
  layouts: [],
  navigation: [],
  translations: {},
  preferences: {},
  catalogs: [],
  pipelines: [],
};

it.each([
  ['en', 'Translation resource', 'Records', 'Record import'],
  ['ru', 'Ресурс переводов', 'Записи', 'Импорт записей'],
] as const)(
  'shows localized resource groups and names in %s',
  (language, name, category, resource) => {
    labels.language = language;
    const editor = mount(TranslationsEditor, { props: { bundle } });
    try {
      const select = editor.get(`select[aria-label="${name}"]`);
      const entries = select
        .findAll('option')
        .filter((option) => option.attributes('value') !== 'objects');
      expect(entries.map((option) => option.attributes('value')).sort()).toEqual(
        Object.keys(factoryLabelAreas).sort(),
      );
      for (const option of entries) {
        expect(option.text()).not.toMatch(/\.json|localizationArea/);
      }
      expect(
        select.get(`optgroup[label="${category}"] option[value="records/import.json"]`).text(),
      ).toBe(resource);
    } finally {
      editor.unmount();
      labels.language = 'en';
    }
  },
);

it('uses metadata overrides for category and resource names', () => {
  labels.overrides = {
    localizationCategoryRecords: 'CRM records',
    localizationAreaRecordsImport: 'Load records',
  };
  const editor = mount(TranslationsEditor, { props: { bundle } });
  try {
    expect(
      editor.get('optgroup[label="CRM records"] option[value="records/import.json"]').text(),
    ).toBe('Load records');
  } finally {
    editor.unmount();
    labels.overrides = {};
  }
});

it('finds an interface message by factory text, saves its override, and resets it', async () => {
  const editor = mount(TranslationsEditor, { props: { bundle } });
  try {
    await editor.get('select[aria-label="Translation resource"]').setValue('records/import.json');
    await editor
      .get('input[aria-label="Search translation keys or text"]')
      .setValue('requires an integer');
    const translation = editor.get('input[placeholder="This field requires an integer."]');
    await translation.setValue('Supply a whole number.');
    const edited = editor.emitted<[ConfigurationBundle]>('change')!.at(-1)![0];
    expect(edited.translations.en?.common).toEqual({
      'ui.importErrorInteger': 'Supply a whole number.',
    });
    expect(bundle.translations).toEqual({});
    await editor.setProps({ bundle: edited });
    await editor
      .get('input[aria-label="Search translation keys or text"]')
      .setValue('Supply a whole number.');
    await translation.trigger('focus');
    await translation.setValue('');
    const reset = editor.emitted<[ConfigurationBundle]>('change')!.at(-1)![0];
    expect(reset.translations.en?.common).toEqual({});
    await editor.setProps({ bundle: reset });
    expect(translation.attributes('placeholder')).toBe('This field requires an integer.');
    expect(editor.find('input[placeholder="This field requires an integer."]').exists()).toBe(true);
    await translation.trigger('blur');
    expect(editor.find('input[placeholder="This field requires an integer."]').exists()).toBe(
      false,
    );
  } finally {
    editor.unmount();
  }
});
