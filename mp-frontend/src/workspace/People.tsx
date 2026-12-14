import { RecordPicker, type PickerProps } from './RecordPicker'

// Mentions and history filters select readable users, without a relation
// candidate field on the card or a separate administrative directory.
export function People(props: PickerProps) {
  return <RecordPicker {...props} object="User" titleField="name" />
}
