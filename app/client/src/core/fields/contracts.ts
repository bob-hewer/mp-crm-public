import type { Component } from 'vue';
import type { FieldDescriptor } from '@core/metadata/contracts';
export interface FieldContext {
  field: FieldDescriptor;
  objectKey?: string;
  timeZone: string;
  locale: string;
  allDay?: boolean;
}
export interface FieldHandler {
  toInput(value: unknown, context: FieldContext): string | boolean;
  fromInput(value: string | boolean, context: FieldContext): unknown;
  format(value: unknown, context: FieldContext): string;
}
export interface FieldRegistration {
  handler: FieldHandler;
  edit: Component;
  read: Component;
}
export interface FieldResource {
  handler: string;
  edit: string;
  read: string;
}
export interface FieldRuntime {
  resolve(field: FieldDescriptor): FieldRegistration;
  /** Warm trusted registered UI modules without mounting editors or loading record data. */
  preload?(fields: readonly FieldDescriptor[], signal?: AbortSignal): Promise<void>;
}
export class FieldInputError extends Error {
  constructor(public readonly key: string) {
    super(key);
    this.name = 'FieldInputError';
  }
}
