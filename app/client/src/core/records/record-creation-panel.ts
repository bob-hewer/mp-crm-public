import type { InjectionKey } from 'vue';
import type { Filter, RecordEnvelope, RecordValues } from './contracts';
import type { RecordOpeningContext } from './record-opening';

export const recordCreationPanel = Symbol('Record creation panel') as InjectionKey<{
  open(
    objectKey: string,
    values?: RecordValues,
    option?: string,
    context?: RecordOpeningContext,
    filters?: Filter[],
  ): Promise<RecordEnvelope | undefined>;
}>;
