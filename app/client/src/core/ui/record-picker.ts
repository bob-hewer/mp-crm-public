export interface RecordPickerValue {
  objectKey: string;
  id: string;
  label: string;
}

export interface RecordSearchOption {
  id: string;
  label: string;
  disabled?: boolean;
  removable?: boolean;
  collectionRow?: boolean;
  color?: string;
}
