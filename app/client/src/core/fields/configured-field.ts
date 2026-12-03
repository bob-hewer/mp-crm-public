import type { FieldDescriptor } from '@core/metadata/contracts';

/** Adapt a configured scalar control to the ordinary field renderer/editor. */
export function configuredFieldDescriptor(
  key: string,
  source: { type: string; required?: boolean; storage?: string; config?: Record<string, unknown> },
): FieldDescriptor {
  return {
    key: key || 'value',
    type: source.type,
    required: source.required === true,
    editability: 'editable',
    configuredEditability: 'editable',
    computed: false,
    previewInputs: [],
    storage: source.storage ?? 'column',
    resultType: source.type,
    writable: true,
    uiEditable: true,
    copyable: false,
    inlineEditable: false,
    api: { read: true, write: true },
    query: { filter: false, sort: false, search: false },
    presentation: { create: true, detail: true, compact: true, list: true, layoutEditor: true },
    config: source.config ?? {},
    filterOperators: [],
    sortable: false,
    searchable: false,
  };
}
