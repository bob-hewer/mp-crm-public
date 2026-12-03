import type { Component } from 'vue';
import type { FieldDescriptor } from '@core/metadata/contracts';
import type { FieldHandler, FieldRegistration, FieldResource, FieldRuntime } from './contracts';
/** Metadata names trusted IDs, never import paths, constructors or executable text. */
export class FieldRegistry implements FieldRuntime {
  constructor(
    private readonly resources: Readonly<Record<string, FieldResource>>,
    private readonly handlers: ReadonlyMap<string, FieldHandler>,
    private readonly views: ReadonlyMap<string, Component>,
    private readonly loaders: ReadonlyMap<string, () => Promise<unknown>> = new Map(),
  ) {}
  async preload(fields: readonly FieldDescriptor[], signal?: AbortSignal): Promise<void> {
    const resources = fields.flatMap((field) => {
      const descriptor = this.resources[field.computed ? field.resultType : field.type];
      return descriptor ? [descriptor] : [];
    });
    const ids = new Set([
      ...resources.map((descriptor) => descriptor.read),
      ...resources.map((descriptor) => descriptor.edit),
    ]);
    // Readers become ready first. Parsing a heavy editor yields to foreground input.
    for (const id of ids) {
      const loader = this.loaders.get(id);
      if (!loader) continue;
      signal?.throwIfAborted();
      await new Promise<void>((resolve) => {
        if (typeof requestIdleCallback === 'function')
          requestIdleCallback(() => resolve(), { timeout: 500 });
        else setTimeout(resolve, 0);
      });
      signal?.throwIfAborted();
      // Import failures remain retryable on the next warmup or real mount.
      await loader();
    }
  }
  resolve(field: FieldDescriptor): FieldRegistration {
    const type = field.computed ? field.resultType : field.type;
    const descriptor = Object.hasOwn(this.resources, type)
      ? this.resources[type]
      : this.resources['unsupported'];
    if (!descriptor) throw new Error('Missing unsupported-field registration');
    const handler = this.handlers.get(descriptor.handler);
    const edit = this.views.get(descriptor.edit);
    const read = this.views.get(descriptor.read);
    if (!handler || !edit || !read) throw new Error(`Unknown field resource for ${type}`);
    return { handler, edit, read };
  }
}
