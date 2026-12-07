import { z } from 'zod';
import { segment } from '@core/http/paths';
import { coloringSchema, type Coloring } from '@core/presentation/coloring';
import { changedResources } from './changed-resources';
import { FieldRetirementsApi } from './field-retirements-api';
import type { IHttpClient } from '@core/http/i-http-client';
import type { CatalogSource } from './catalogs';
import {
  exportSchema,
  lifecycleSchema,
  type LifecycleTarget,
  type LifecycleOperation,
  planSchema,
  publicationSchema,
  editorSchema,
  viewFieldOptionsSchema,
  type ConfigurationBundle,
  type EntitySource,
} from './contracts';
export type LayoutField = [objectKey: string, fieldKey: string];

const tableColoringSchema = z.object({
  revision: z.string(),
  coloring: coloringSchema.nullable(),
});
const savedTableColoringSchema = tableColoringSchema.extend({ changed: z.boolean() });

function layoutAdditions(single?: LayoutField, batch?: LayoutField[]) {
  const fields = batch ?? (single ? [single] : []);
  return fields.length
    ? { layoutFields: fields.map(([objectKey, fieldKey]) => ({ objectKey, fieldKey })) }
    : {};
}

export class ConfigurationApi {
  constructor(private readonly http: IHttpClient) {}
  get retirements() {
    return new FieldRetirementsApi(this.http);
  }
  tableColoring(objectKey: string, signal?: AbortSignal) {
    return this.http.request(
      `/api/admin/configuration/objects/${segment(objectKey)}/table-coloring`,
      tableColoringSchema,
      { signal },
    );
  }
  saveTableColoring(objectKey: string, expectedRevision: string, coloring: Coloring | null) {
    return this.http.request(
      `/api/admin/configuration/objects/${segment(objectKey)}/table-coloring`,
      savedTableColoringSchema,
      { method: 'PUT', body: { expectedRevision, coloring } },
    );
  }
  applyFiles(operation: 'reload' | 'rebuild') {
    return this.http.request(
      `/api/admin/configuration/files/${operation}`,
      z.object({
        revision: z.string(),
        changed: z.boolean(),
        repairs: z.array(z.string()),
      }),
      { method: 'POST' },
    );
  }
  export(signal?: AbortSignal) {
    return this.http.request('/api/admin/configuration/export', exportSchema, { signal });
  }
  lifecycle(
    target: LifecycleTarget,
    operation: LifecycleOperation,
    expectedRevision: string,
    confirmation = '',
  ) {
    return this.http.request('/api/admin/configuration/lifecycle', lifecycleSchema, {
      method: 'POST',
      body: { ...target, operation, expectedRevision, confirmation },
    });
  }
  editor(signal?: AbortSignal) {
    return this.http.request('/api/admin/configuration/editor', editorSchema, { signal });
  }
  viewFields(entity: EntitySource, signal?: AbortSignal, catalogs?: readonly CatalogSource[]) {
    return this.http.request(
      '/api/admin/configuration/editor/view-fields',
      viewFieldOptionsSchema,
      {
        method: 'POST',
        body: { entity, ...(catalogs ? { catalogs } : {}) },
        signal,
      },
    );
  }
  saveResources(
    source: ConfigurationBundle,
    revision: string,
    before: ConfigurationBundle,
    fields?: LayoutField[],
  ) {
    return this.http.request('/api/admin/configuration/resources', publicationSchema, {
      method: 'POST',
      body: {
        expectedRevision: revision,
        changes: changedResources(before, source),
        ...layoutAdditions(undefined, fields),
      },
    });
  }
  plan(bundle: ConfigurationBundle, layoutField?: LayoutField, layoutFields?: LayoutField[]) {
    return this.http.request('/api/admin/configuration/plan', planSchema, {
      method: 'POST',
      body: { bundle, ...layoutAdditions(layoutField, layoutFields) },
    });
  }
  publish(
    bundle: ConfigurationBundle,
    expectedRevision: string,
    expectedSourceDigest: string,
    layoutField?: LayoutField,
    layoutFields?: LayoutField[],
  ) {
    return this.http.request('/api/admin/configuration/publish', publicationSchema, {
      method: 'POST',
      body: {
        bundle,
        expectedRevision,
        expectedSourceDigest,
        ...layoutAdditions(layoutField, layoutFields),
      },
    });
  }
}
