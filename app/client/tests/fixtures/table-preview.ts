import '../../src/styles/main.css';
import { createApp, h } from 'vue';
import { createPinia } from 'pinia';
import { VueQueryPlugin } from '@tanstack/vue-query';
import { createRouter, createMemoryHistory } from 'vue-router';
import ui from '@nuxt/ui/vue-plugin';
import UApp from '@nuxt/ui/components/App.vue';
import { createFieldRuntime } from '../../src/bootstrap/register-fields';
import { createRuntime } from '../../src/bootstrap/runtime';
import TableFieldPreview from '@core/records/views/TableFieldPreview.vue';
import FieldValue from '@core/fields/FieldValue.vue';
import FieldEditor from '@core/fields/FieldEditor.vue';
import PreviewFieldValue from '@core/forms/PreviewFieldValue.vue';
import { field } from '../unit/fixtures';
const runtime = createRuntime();
const examples = [
  {
    field: field('amount', 'currency', { config: { currency: 'RUB', precision: 2 } }),
    value: '5000.00',
    objectKey: 'Test',
  },
  { field: field('start', 'datetime'), value: '2026-10-03T10:00:00Z', objectKey: 'Test' },
  ...[
    'short_text',
    'long_text',
    'integer',
    'decimal',
    'date',
    'duration',
    'url',
    'enum',
    'multi_enum',
    'string_array',
    'multi_url',
  ].map((type) => ({
    field: field(type, type, {
      config: { options: [{ key: 'one', label: 'One', color: '#22c55e' }] },
    }),
    value: (
      {
        short_text: 'Text',
        long_text: 'Text',
        integer: 42,
        decimal: '1.5',
        date: '2026-10-03',
        duration: 3600,
        url: 'https://example.com',
        enum: 'one',
        multi_enum: ['one'],
        string_array: ['Text'],
        multi_url: ['https://example.com'],
      } as Record<string, unknown>
    )[type],
    objectKey: 'Test',
  })),
  ...['checkbox', 'switch', 'select'].flatMap((displayMode) =>
    [true, false, null].map((value) => ({
      field: field(`${displayMode}-${value}`, 'boolean', { config: { displayMode } }),
      value,
      objectKey: 'Test',
    })),
  ),
];
const app = createApp({
  render: () =>
    h(
      UApp,
      {},
      {
        default: () => [
          ...['small', 'medium', 'large'].map((density) =>
            h('div', { class: 'record-table', 'data-row-height': density }, [
              h('table', { class: 'record-table-grid' }, [
                h('tbody', [
                  h(
                    'tr',
                    examples.map((props) =>
                      h('td', { 'data-example': props.field.key }, [h(TableFieldPreview, props)]),
                    ),
                  ),
                ]),
              ]),
            ]),
          ),
          ...['column', 'stacked'].map((presentation) =>
            h(
              'section',
              {
                class: 'widget-layout',
                'data-matrix': presentation,
                style: 'display:grid;grid-template-columns:repeat(3,360px);gap:12px;padding:16px',
              },
              examples.map((props) =>
                h(
                  'div',
                  {
                    class: `record-widget-field ${presentation === 'column' ? 'record-widget--inline' : ''}`,
                    'data-presentation': presentation,
                    'data-example': props.field.key,
                  },
                  [
                    h(FieldEditor, {
                      class: 'record-field-shell',
                      field: props.field,
                      label: props.field.key,
                      entry: {
                        state: 'value',
                        input: createFieldRuntime()
                          .resolve(props.field)
                          .handler.toInput(props.value, {
                            field: props.field,
                            locale: 'ru-RU',
                            timeZone: 'UTC',
                          }),
                      },
                      compactActions: true,
                      quiet: true,
                    }),
                  ],
                ),
              ),
            ),
          ),
          h(
            'section',
            { 'data-matrix': 'kanban', style: 'width:360px;padding:16px' },
            examples.map((props) =>
              h('div', { class: 'kanban-card__field', 'data-example': props.field.key }, [
                h('span', { class: 'kanban-card__field-label' }, props.field.key),
                h('span', { class: 'line-clamp-3' }, [h(FieldValue, props)]),
              ]),
            ),
          ),
          h('div', { id: 'card-control' }, [h(PreviewFieldValue, examples[0]!)]),
        ],
      },
    ),
});
runtime.install(app);
app.use(createPinia());
app.use(VueQueryPlugin, { queryClient: runtime.cache });
app.use(
  createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/:pathMatch(.*)*', component: { render: () => null } }],
  }),
);
app.use(ui);
app.mount('#app');
