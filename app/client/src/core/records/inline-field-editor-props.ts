import type { FieldDescriptor, ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordValues, RecordEnvelope } from './contracts';
import type { Component } from 'vue';
import type { FieldSize } from '@core/fields/field-theme';

export interface InlineControl {
  component: Component;
  props?: Record<string, unknown>;
}

export interface InlineFieldEditorProps {
  field: FieldDescriptor;
  metadata?: ObjectDescriptor;
  record?: RecordEnvelope;
  value: unknown;
  busy?: boolean;
  objectKey: string;
  modelRevision: string;
  formId?: string;
  externalActions?: boolean;
  quiet?: boolean;
  heading?: boolean;
  allDay?: boolean;
  automatic?: boolean;
  control?: InlineControl;
  readOnly?: boolean;
  size?: FieldSize;
  autosave?: (values: RecordValues, baseline: unknown) => Promise<RecordEnvelope | undefined>;
}
