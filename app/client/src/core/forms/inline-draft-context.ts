import type { InjectionKey } from 'vue';
import type { DraftEntry } from './record-draft';
import type { RecordValues } from '@core/records/contracts';

export interface InlineDraftContext {
  get?(
    key: string,
  ): { value: unknown; valid: boolean; entry?: DraftEntry; original: unknown } | undefined;
  change(key: string, value: unknown, valid: boolean, entry?: DraftEntry, original?: unknown): void;
  clear(key: string): void;
  groupChanges?(key: string): RecordValues | null | undefined;
  captureSave?(keys: string[]): (accepted: RecordValues) => boolean;
  setBusy?(key: string, busy: boolean): void;
  registerAutosave?(flush: () => Promise<void>): () => void;
}
export const inlineDraftContext = Symbol('Inline record draft') as InjectionKey<InlineDraftContext>;
