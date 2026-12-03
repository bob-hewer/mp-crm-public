import { reactive, type InjectionKey } from 'vue';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope } from '@core/records/contracts';
import type { RequestEpoch } from '@core/http/request-epoch';
import { ApiError } from '@core/http/errors';
import type { RecordScopes } from '@core/query/record-scopes';
import type { DraftEntry } from './record-draft';

export interface InlineDraftValue {
  value: unknown;
  valid: boolean;
  entry?: DraftEntry;
  original: unknown;
}
export type InlineDraftValues = Record<string, InlineDraftValue>;
interface RetainedDraft {
  objectKey: string;
  id: string;
  fields: InlineDraftValues;
  users: number;
  generation: number;
  retired: boolean;
  editable: Set<string>;
  checking?: Promise<void>;
  again: boolean;
}

/** Session-local input, never server Query data or persistent browser storage. */
export class InlineDraftRecovery {
  private readonly rows = new Map<string, RetainedDraft>();

  constructor(
    private readonly epoch: RequestEpoch,
    private readonly read: (objectKey: string, id: string) => Promise<RecordEnvelope>,
    private readonly describe: (objectKey: string) => Promise<ObjectDescriptor>,
  ) {
    epoch.onAdvance(() => {
      for (const row of this.rows.values()) this.clear(row);
      this.rows.clear();
    });
  }

  acquire(metadata: ObjectDescriptor, record: RecordEnvelope) {
    const key = JSON.stringify([metadata.key, record.id]);
    let row = this.rows.get(key);
    if (!row || row.retired) {
      row = {
        objectKey: metadata.key,
        id: record.id,
        fields: reactive<InlineDraftValues>({}),
        users: 0,
        generation: this.epoch.generation,
        retired: false,
        editable: new Set(),
        again: false,
      };
      this.rows.set(key, row);
    }
    const owned = row;
    owned.users++;
    this.prune(owned, metadata, record);
    return {
      fields: owned.fields,
      current: (field: string) =>
        this.rows.get(key) === owned &&
        owned.generation === this.epoch.generation &&
        !owned.retired &&
        owned.editable.has(field),
      settle: () => {
        if (!owned.users && !Object.keys(owned.fields).length && this.rows.get(key) === owned)
          this.rows.delete(key);
      },
      reconcile: (definition: ObjectDescriptor, value: RecordEnvelope) =>
        this.prune(owned, definition, value),
      release: () => {
        owned.users--;
        if (!Object.keys(owned.fields).length) {
          if (this.rows.get(key) === owned) this.rows.delete(key);
        } else void this.check(owned);
      },
    };
  }

  async revalidate(scopes?: RecordScopes): Promise<void> {
    await Promise.all(
      [...this.rows.values()]
        .filter(
          (row) =>
            Object.keys(row.fields).length &&
            (!scopes ||
              (Object.hasOwn(scopes, row.objectKey) &&
                (scopes[row.objectKey] === null || scopes[row.objectKey]?.includes(row.id)))),
        )
        .map((row) => this.check(row)),
    );
  }

  private clear(row: RetainedDraft) {
    for (const key of Object.keys(row.fields)) delete row.fields[key];
  }

  private prune(
    row: RetainedDraft,
    metadata: ObjectDescriptor,
    record: RecordEnvelope,
    complete = false,
  ) {
    if (
      row.retired ||
      row.generation !== this.epoch.generation ||
      record.deletedAt ||
      !metadata.actions['read']
    ) {
      row.retired = true;
      this.clear(row);
      return;
    }
    row.editable = new Set(
      metadata.fields
        .filter((field) => field.api.read && field.uiEditable)
        .map((field) => field.key),
    );
    for (const key of Object.keys(row.fields)) {
      const field = metadata.fields.find((field) => field.key === key);
      if (!field?.api.read || !field.uiEditable || (complete && !Object.hasOwn(record.values, key)))
        delete row.fields[key];
    }
  }

  private check(row: RetainedDraft): Promise<void> {
    if (row.checking) {
      row.again = true;
      return row.checking;
    }
    row.checking = (async () => {
      do {
        row.again = false;
        if (row.generation !== this.epoch.generation || !Object.keys(row.fields).length) return;
        try {
          const [metadata, record] = await Promise.all([
            this.describe(row.objectKey),
            this.read(row.objectKey, row.id),
          ]);
          // A notice received during these reads requires a new authorization read.
          if (!row.again) this.prune(row, metadata, record, true);
        } catch (error) {
          if (error instanceof ApiError && [401, 403, 404, 410].includes(error.status)) {
            row.retired = true;
            this.clear(row);
          }
          // A transport failure is not evidence of deletion or permission loss.
        }
      } while (row.again);
    })().finally(() => {
      row.checking = undefined;
      if (!row.users && !Object.keys(row.fields).length) {
        const key = JSON.stringify([row.objectKey, row.id]);
        if (this.rows.get(key) === row) this.rows.delete(key);
      }
    });
    return row.checking;
  }
}

export const inlineDraftRecoveryPort = Symbol(
  'Inline draft recovery',
) as InjectionKey<InlineDraftRecovery>;
