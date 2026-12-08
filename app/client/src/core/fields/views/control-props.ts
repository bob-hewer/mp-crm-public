import type { FieldDescriptor } from '@core/metadata/contracts';
import type { ControlDraft } from '@core/forms/record-draft';
import type { FieldSize, FieldVariant } from '../field-theme';
export interface ControlProps {
  input: string | boolean;
  field: FieldDescriptor;
  disabled?: boolean;
  readOnly?: boolean;
  hideValueLink?: boolean;
  invalid?: boolean;
  describedBy?: string;
  quiet?: boolean;
  /** Display the same quiet control without its interactive machinery until focus. */
  dormant?: boolean;
  heading?: boolean;
  placeholder?: string;
  pills?: boolean;
  optionIcon?: string;
  allDay?: boolean;
  variant?: FieldVariant;
  size?: FieldSize;
  resetKey?: number;
  substitutionLabel?: string;
  id?: string;
  label?: string;
  objectKey?: string;
  recordId?: string;
  modelRevision?: string;
  recordVersion?: number;
  optionsPurpose?: 'select' | 'filter' | 'authoring' | 'default';
  controlDraft?: ControlDraft;
}
