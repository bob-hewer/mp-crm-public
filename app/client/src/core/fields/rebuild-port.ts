import type { InjectionKey } from 'vue';

export interface FieldJobCommand {
  objectKey: string;
  fieldKey: string;
  idempotencyKey: string;
}
export interface FieldRebuildCommand extends FieldJobCommand {
  runAutomations: boolean;
}
export interface FieldRebuildPort {
  rebuild(command: FieldRebuildCommand): Promise<void>;
  fillGenerated(command: FieldJobCommand): Promise<void>;
}
export const fieldRebuildPort = Symbol('FieldRebuild') as InjectionKey<FieldRebuildPort>;
