import { InputControl } from './ActionControls'
import type { ChecklistItem } from './checklist-value'
import { CollectionControl, type CollectionEditorProps } from './CollectionControl'
import { CheckboxControl } from './ValueControls'

export function ChecklistControl(props: CollectionEditorProps<ChecklistItem>) {
  const { appearance } = props
  return <CollectionControl<ChecklistItem> {...props} readOnly={props.disabled} blank={{ text: '', checked: false }}
    filled={item => !!item.text.trim()}>
    {({ value, onValueChange, clearLabel, ...entry }, _, commit) => {
      const mark = commit && <span data-field-view="" className="flex shrink-0">
        <CheckboxControl appearance={appearance} checkedTone="neutral" label={value.text || entry.label}
          checked={value.checked} onCheckedChange={checked => commit({ ...value, checked })}>
          <span className="sr-only">{value.text}</span>
        </CheckboxControl>
      </span>
      return <InputControl {...entry} appearance={appearance} value={value.text} startContent={mark} addHint={!commit}
        className={value.checked ? 'text-muted line-through' : undefined}
        onValueChange={text => onValueChange({ ...value, text })}
        clear={clearLabel ? { label: clearLabel, onClear: () => onValueChange({ ...value, text: '' }) } : undefined} />
    }}
  </CollectionControl>
}
