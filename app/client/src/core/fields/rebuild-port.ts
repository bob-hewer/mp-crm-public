import type { InjectionKey } from 'vue';

export interface FieldRebuildCommand {
  objectKey: string;
  fieldKey: string;
  runAutomations: boolean;
  idempotencyKey: string;
}
export interface FieldRebuildPort {
  rebuild(command: FieldRebuildCommand): Promise<void>;
}
export const fieldRebuildPort = Symbol('FieldRebuild') as InjectionKey<FieldRebuildPort>;
