import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { AuthApi } from '@core/auth/auth-api';
import { SessionCoordinator } from '@core/auth/session-coordinator';
import type { IHttpClient } from '@core/http/i-http-client';
import { RequestEpoch } from '@core/http/request-epoch';
import { PreferencesApi } from '@core/preferences/preferences-api';
import { fieldsPort, metadataPort, preferencesPort, sessionPort } from '@core/runtime/ports';
import type { ObjectDescriptor, FieldDescriptor } from '@core/metadata/contracts';
import type { FieldRuntime } from '@core/fields/contracts';
import { TextHandler } from '@core/fields/handlers/text-handler';
import { IntegerHandler } from '@core/fields/handlers/integer-handler';
import { BooleanHandler } from '@core/fields/handlers/boolean-handler';
import { DecimalHandler } from '@core/fields/handlers/decimal-handler';
import type { ConfigurationBundle } from '@platform/configuration/application/contracts';
export function field(
  key = 'name',
  type = 'short_text',
  extras: Partial<FieldDescriptor> = {},
): FieldDescriptor {
  return {
    key,
    type,
    required: false,
    editability: 'editable',
    configuredEditability: 'editable',
    computed: false,
    previewInputs: null,
    storage: 'column',
    resultType: type,
    writable: true,
    uiEditable: true,
    copyable: true,
    inlineEditable: true,
    api: { read: true, write: true },
    query: { filter: true, sort: true, search: true },
    presentation: {
      create: true,
      detail: true,
      compact: true,
      list: true,
      layoutEditor: true,
    },
    config: {},
    filterOperators: ['eq', 'in', 'is_null'],
    sortable: true,
    searchable: true,
    ...extras,
  };
}
export function object(fields = [field()]): ObjectDescriptor {
  const properties = Object.fromEntries(fields.map((item) => [item.key, { type: 'string' }]));
  const schema = {
    type: 'object' as const,
    properties,
    required: [],
    additionalProperties: false as const,
  };
  return {
    key: 'WorkItem',
    persistence: 'physical',
    titleField: 'name',
    fields,
    relations: [],
    actions: { read: true, create: true, update: true },
    policyRevision: 1,
    modelRevision: 'model-revision',
    schemaRevision: 'schema-revision',
    ui: {
      recordOpenMode: 'page',
      icon: 'database',
      color: '#18181b',
      recordViews: {
        table: { enabled: true },
        kanban: { enabled: false },
        calendar: { enabled: false },
      },
    },
    valuesSchemas: { read: schema, create: schema, patch: schema },
  };
}
export const runtime: FieldRuntime = {
  resolve(descriptor) {
    const handlers = {
      integer: new IntegerHandler(),
      boolean: new BooleanHandler(),
      decimal: new DecimalHandler(),
    };
    const handler = handlers[descriptor.type as keyof typeof handlers] ?? new TextHandler();
    return { handler, read: {}, edit: {} };
  },
};
export const bundle: ConfigurationBundle = {
  formatVersion: 1,
  entities: [
    {
      formatVersion: 2,
      key: 'WorkItem',
      titleField: 'name',
      fields: { name: { type: 'short_text' } },
    },
  ],
  layouts: [],
  navigation: null,
  translations: {},
};

export function fieldEditorEnvironment(readObject = async (key: string) => ({ ...object(), key })) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return {
    plugins: [[VueQueryPlugin, { queryClient }]] satisfies [
      [typeof VueQueryPlugin, { queryClient: QueryClient }],
    ],
    provide: {
      [fieldsPort as symbol]: runtime,
      [metadataPort as symbol]: { object: readObject },
    },
  };
}

// Mount record views with the read-only, signed-out application context.
// Network requests remain unexpected for this fixture.
export function inactivePreferencePorts(cache: QueryClient) {
  const http: IHttpClient = {
    async request(path) {
      throw new Error(`Unexpected preference or session request: ${path}`);
    },
  };
  const api = new AuthApi(http);
  return {
    [preferencesPort as symbol]: new PreferencesApi(http),
    [sessionPort as symbol]: {
      api,
      coordinator: new SessionCoordinator(api, cache, new RequestEpoch()),
    },
  };
}
