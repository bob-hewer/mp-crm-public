import { translateUi } from '@core/i18n/ui-text';
import type { FieldDescriptor } from '@core/metadata/contracts';
import type { HumanField } from './human-tasks-api';

export function humanText(
  fallback: string,
  key: string | null | undefined,
  translate: (key: string) => string,
): string {
  if (!key) return fallback;
  const text = translate(key);
  return text === key ? fallback : text;
}
export const humanKinds = () =>
  [
    ['short_text', translateUi('richTextText')],
    ['long_text', translateUi('fieldType_long_text')],
    ['integer', translateUi('fieldType_integer')],
    ['decimal', translateUi('automationsDecimalNumber')],
    ['currency', translateUi('automationsCurrency')],
    ['boolean', translateUi('automationsYesNo')],
    ['date', translateUi('fieldType_date')],
    ['datetime', translateUi('fieldType_datetime')],
    ['duration', translateUi('scheduleDuration')],
    ['url', translateUi('fieldType_url')],
    ['email', 'Email'],
    ['phone', translateUi('fieldType_phone')],
    ['enum', translateUi('selection')],
    ['multi_enum', translateUi('automationsMultipleChoice')],
    ['string_array', translateUi('automationsStringList')],
    ['multi_url', translateUi('automationsLinkList')],
    ['multi_email', translateUi('fieldType_multi_email')],
    ['multi_phone', translateUi('fieldType_multi_phone')],
    ['relation', translateUi('fieldType_relation')],
    ['relation_many', translateUi('automationsMultipleRelations')],
  ] as const;
export function humanDescriptor(field: HumanField, translate = translateUi): FieldDescriptor {
  const type =
    field.kind === 'text'
      ? 'long_text'
      : field.kind === 'number'
        ? 'decimal'
        : field.kind === 'choice'
          ? 'enum'
          : field.kind;
  return {
    key: field.key,
    type,
    resultType: type,
    required: field.required,
    editability: 'editable',
    configuredEditability: 'editable',
    computed: false,
    previewInputs: [],
    storage: 'column',
    writable: true,
    uiEditable: true,
    copyable: true,
    inlineEditable: true,
    api: { read: true, write: true },
    query: { filter: false, sort: false, search: false },
    presentation: { create: true, detail: true, compact: true, list: true, layoutEditor: true },
    config:
      field.kind === 'choice'
        ? {
            options: field.options.map((key) => ({
              key,
              label: humanText(key, field.optionLabelKeys?.[key], translate),
            })),
          }
        : field.config,
    filterOperators: [],
    sortable: false,
    searchable: false,
  };
}
