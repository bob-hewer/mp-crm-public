import { Field } from '@base-ui/react/field'
import { useState, type ReactNode } from 'react'
import { defaultAppearance, type ControlAppearance } from './control-appearance'
import { textClasses } from './typography'

const tile = 'm-1.25 w-77.5 min-w-0 max-w-full px-1.25'
// The label and static value share the control's inset and reserved stroke.
const inset = 'border-x border-transparent px-inset-md'
const caption = `block truncate text-muted ${inset} ${textClasses('small')}`

export type TileControl = {
  label: string
  required?: boolean
  appearance: ControlAppearance<'ghost' | 'outline'>
}

type Tile = {
  label: string
  fieldType: string
}

export function TiledField({ label, fieldType, dark, required, children }: Tile & {
  dark: boolean
  required?: boolean
  children: (control: TileControl) => ReactNode
}) {
  const [focused, setFocused] = useState(false)
  const appearance: TileControl['appearance'] = {
    ...defaultAppearance, dark, variant: focused ? 'outline' : 'ghost',
    border: { ...defaultAppearance.border, width: 1, alpha: focused ? 100 : 0 },
  }
  return (
    <Field.Root className={tile} data-field-type={fieldType}
      onFocusCapture={() => setFocused(true)}
      onBlurCapture={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false)
      }}>
      <Field.Label className={caption}>
        <span>{label}</span>{required && <span aria-hidden className="ms-1">*</span>}
      </Field.Label>
      {children({ label, appearance, required })}
    </Field.Root>
  )
}

export function TiledValue({ label, fieldType, value }: Tile & { value: string }) {
  return (
    <dl className={tile} data-field-type={fieldType}>
      <dt className={caption}>{label}</dt>
      <dd className={`${inset} ${textClasses('body')} flex min-h-control-md items-center wrap-anywhere`}>{value}</dd>
    </dl>
  )
}
