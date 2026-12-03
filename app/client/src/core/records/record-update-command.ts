import type { InjectionKey } from 'vue';
import type { RecordEnvelope, RecordValues } from './contracts';

/** Specialized objects keep their domain command while sharing field editing and undo. */
export interface RecordUpdateCommand {
  readonly objectKey: string;
  update(record: RecordEnvelope, values: RecordValues): Promise<RecordEnvelope>;
  committed(record: RecordEnvelope): void;
}
export const recordUpdateCommand = Symbol(
  'Record update command',
) as InjectionKey<RecordUpdateCommand>;
