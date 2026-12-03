import { translateUi } from '@core/i18n/ui-text';
import { ref, shallowRef } from 'vue';
import type { MetadataApi } from '@core/metadata/metadata-api';
import type { RecordsApi } from '@core/records/records-api';
import type { RecordEnvelope } from '@core/records/contracts';
import type { RelationsApi } from './relations-api';
import type { RelationAddress, RecordReference } from './contracts';
import { sameValue } from '@core/records/value-equality';
import { cloneJson } from '@core/value/clone-json';

interface CreatedLink {
  address: RelationAddress;
  modelRevision: string;
  child: RecordReference;
}

/** Creation is committed independently; recovery repeats only the relation command. */
export class CreatedRelationLink {
  readonly pending = shallowRef<CreatedLink>();
  readonly busy = ref(false);
  readonly error = shallowRef<unknown>();
  readonly replacement = shallowRef<RecordReference>();
  private generation = 0;

  constructor(
    private readonly records: Pick<RecordsApi, 'get'>,
    private readonly metadata: Pick<MetadataApi, 'object'>,
    private readonly relations: Pick<RelationsApi, 'query' | 'change'>,
    private readonly linked: (pending: CreatedLink) => Promise<void>,
  ) {}

  cancel() {
    this.generation++;
    this.pending.value = undefined;
    this.replacement.value = undefined;
    this.error.value = undefined;
    this.busy.value = false;
  }

  async create(
    address: RelationAddress,
    modelRevision: string,
    create: () => Promise<RecordEnvelope | undefined>,
  ) {
    if (this.busy.value || this.pending.value) return;
    const generation = this.generation;
    const captured = cloneJson(address);
    this.busy.value = true;
    this.error.value = undefined;
    try {
      const child = await create();
      if (generation !== this.generation || !child) return;
      this.pending.value = {
        address: captured,
        modelRevision,
        child: { objectKey: child.objectKey, recordId: child.id },
      };
    } catch (error) {
      if (generation === this.generation) this.error.value = error;
    } finally {
      if (generation === this.generation) this.busy.value = false;
    }
    if (generation === this.generation && this.pending.value) await this.retry();
  }

  async retry(replace = false) {
    const pending = this.pending.value;
    if (!pending || this.busy.value) return;
    const generation = this.generation;
    const confirmed = replace ? this.replacement.value : undefined;
    this.busy.value = true;
    this.error.value = undefined;
    this.replacement.value = undefined;
    try {
      const { address, child } = pending;
      const [metadata, parent] = await Promise.all([
        this.metadata.object(address.anchor.objectKey),
        this.records.get(address.anchor.objectKey, address.anchor.recordId),
      ]);
      if (generation !== this.generation) return;
      const descriptor = metadata.relations.find((item) => item.field === address.descriptor.field);
      if (
        metadata.modelRevision !== pending.modelRevision ||
        !sameValue(descriptor, address.descriptor) ||
        !descriptor?.relatedObjects.includes(child.objectKey)
      )
        throw new Error(translateUi('relationsTheRelationConfigurationHasChangedOpenThe'));
      if (
        parent.deletedAt ||
        !metadata.actions['update'] ||
        !metadata.fields.some(
          (field) => field.key === descriptor.field && field.uiEditable && field.api.read,
        )
      )
        throw new Error(translateUi('relationsThisRelationCanNoLongerBeEdited'));

      const pages = await Promise.all(
        (descriptor.cardinality === 'one' ? descriptor.relatedObjects : [child.objectKey]).map(
          (relatedObject) =>
            this.relations.query({
              ...address,
              relatedObject,
              query: { limit: descriptor.cardinality === 'one' ? 2 : 1, offset: 0, filters: [] },
              ...(descriptor.cardinality === 'many' ? { recordIds: [child.recordId] } : {}),
            }),
        ),
      );
      const current = {
        items: pages.flatMap((page) => page.items),
        total: pages.reduce((total, page) => total + page.total, 0),
      };
      if (generation !== this.generation) return;
      const alreadyLinked = current.items.some(
        (item) => item.id === child.recordId && item.objectKey === child.objectKey,
      );
      if (!alreadyLinked) {
        let operation: 'link' | 'set' = 'link';
        if (descriptor.cardinality === 'one' && current.total) {
          const existing = current.items[0];
          const reference =
            existing && existing.referenceReadable !== false && current.total === 1
              ? { objectKey: existing.objectKey, recordId: existing.id }
              : undefined;
          if (!reference || !confirmed || !sameValue(reference, confirmed)) {
            this.replacement.value = reference;
            throw new Error(translateUi('relationsTheParentAlreadyHasAnotherRelationReplacing'));
          }
          operation = 'set';
        }
        await this.relations.change(
          address,
          parent.version,
          metadata.modelRevision,
          operation,
          child,
        );
        if (generation !== this.generation) return;
      }
      this.pending.value = undefined;
      await this.linked(pending);
    } catch (error) {
      if (generation === this.generation) this.error.value = error;
    } finally {
      if (generation === this.generation) this.busy.value = false;
    }
  }
}
