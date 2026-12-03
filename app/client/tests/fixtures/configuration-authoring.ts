import { ref } from 'vue';
import type { IHttpClient } from '@core/http/i-http-client';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { LayoutDocument } from '@core/layouts/contracts';
import { ConfigurationApi } from '@platform/configuration/application/configuration-api';
import { ConfigurationDraftState } from '@platform/configuration/application/configuration-draft-state';
import {
  type ConfigurationBundle,
  bundleSchema,
  cloneJson,
  exportSchema,
} from '@platform/configuration/application/contracts';
import type { ConfigurationPorts } from '@platform/configuration/ports';

/** Explicitly isolated UI fixture; publication never reaches a working CRM. */
export function authoringFixture(
  metadata: ObjectDescriptor,
  layout: LayoutDocument,
  navigation: ConfigurationBundle['navigation'] = null,
) {
  const saved = sessionStorage.getItem('geometry-authoring');
  let current = saved
    ? exportSchema.parse(JSON.parse(saved))
    : {
        revision: '1',
        bundle: bundleSchema.parse({
          formatVersion: 1,
          entities: [
            {
              formatVersion: 2,
              key: metadata.key,
              titleField: metadata.titleField,
              fields: Object.fromEntries(
                metadata.fields.map((field) => [
                  field.key,
                  { type: field.type, required: field.required },
                ]),
              ),
            },
          ],
          layouts: [layout],
          navigation,
          translations: {},
        }),
      };
  const requests = ref<string[]>([]);
  const http: IHttpClient = {
    async request(path, decoder, options) {
      requests.value.push(path);
      if (path.endsWith('/export')) return decoder.parse(cloneJson(current));
      if (path.endsWith('/editor'))
        return decoder.parse({
          formatVersion: 1,
          types: [],
          derivedTypes: [],
          relationKinds: [],
          editability: [],
          layouts: [],
          publication: {},
        });
      const body = options?.body;
      if (!body || typeof body !== 'object' || !('bundle' in body))
        throw new Error('Missing fixture bundle');
      const bundle = bundleSchema.parse(body.bundle);
      if (
        bundle.layouts.some((layout) =>
          [layout, ...(layout.legacyLayouts ?? [])].some(
            (document) => 'revision' in document || 'policyRevision' in document,
          ),
        )
      )
        throw new Error('Unsupported properties in layout');
      if (path.endsWith('/plan'))
        return decoder.parse({
          baseRevision: current.revision,
          sourceDigest: JSON.stringify(bundle),
          plan: {},
          applied: false,
        });
      if (path.endsWith('/publish')) {
        const failure = sessionStorage.getItem('geometry-publication-error');
        if (failure) {
          sessionStorage.removeItem('geometry-publication-error');
          throw new Error(failure);
        }
        if (
          !('expectedRevision' in body) ||
          body.expectedRevision !== current.revision ||
          !('expectedSourceDigest' in body) ||
          body.expectedSourceDigest !== JSON.stringify(bundle)
        )
          throw new Error('Fixture publication conflict');
        current = { revision: String(Number(current.revision) + 1), bundle: cloneJson(bundle) };
        sessionStorage.setItem('geometry-authoring', JSON.stringify(current));
        return decoder.parse({
          revision: current.revision,
          sourceDigest: JSON.stringify(bundle),
          changed: true,
          applied: true,
        });
      }
      throw new Error(`Unsupported fixture request ${path}`);
    },
  };
  const ports: ConfigurationPorts = {
    api: new ConfigurationApi(http),
    draft: new ConfigurationDraftState(),
    access: {
      roles: async () => [],
      policy: async () => ({ policyRevision: 1, permissions: [] }),
      savePolicy: async () => {
        throw new Error('No fixture policy writes');
      },
    },
  };
  return {
    ports,
    requests,
    get navigation() {
      return current.bundle.navigation;
    },
    get layout() {
      return current.bundle.layouts.find((item) => item.kind === 'detail') ?? layout;
    },
  };
}
