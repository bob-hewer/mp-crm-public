import { Field } from '@base-ui/react/field'
import { useState, type ReactNode } from 'react'
import { defaultAppearance, type ControlAppearance } from './control-appearance'
import { textClasses } from './typography'

// Dim the whole tile once, including its caption, embedded tags and nested groups.
const tile = `m-1.25 w-77.5 min-w-0 max-w-full px-1.25
  data-disabled:grayscale data-disabled:opacity-50 data-disabled:[&_.border-action]:text-content data-disabled:[&_.control-frame]:opacity-100`
// The label and static value share the control's inset and reserved stroke.
const inset = 'border-x border-transparent px-inset-md'
const caption = `block truncate text-muted ${inset} ${textClasses('small')}`

export type TileControl = {
  label: string
  required?: boolean
  disabled?: boolean
  appearance: ControlAppearance<'ghost' | 'outline'>
}

type Tile = {
  label: string
  fieldType: string
  disabled?: boolean
}

export function TiledField({ controlId, outline = 'focus', label, fieldType, dark, required, disabled = false, children }: Tile & {
  controlId?: string
  outline?: 'focus' | 'always'
  dark: boolean
  required?: boolean
  children: (control: TileControl) => ReactNode
}) {
  const [hasFocus, setFocused] = useState(false)
  const outlined = outline === 'always' || (hasFocus && !disabled)
  const appearance: TileControl['appearance'] = {
    ...defaultAppearance, dark, variant: outlined ? 'outline' : 'ghost',
    border: { ...defaultAppearance.border, width: 1, alpha: outlined ? 100 : 0 },
  }
  return (
    <Field.Root disabled={disabled} className={tile} data-field-type={fieldType}
      onFocusCapture={() => setFocused(true)}
      onBlurCapture={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false)
      }}>
      <Field.Label className={caption} {...(controlId ? { htmlFor: controlId } : {})}>
        <span>{label}</span>{required && <span aria-hidden className="ms-1">*</span>}
      </Field.Label>
      {children({ label, appearance, required, disabled })}
    </Field.Root>
  )
}

export function TiledValue({ label, fieldType, value, disabled }: Tile & { value: string }) {
  return (
    <dl className={tile} data-field-type={fieldType} data-disabled={disabled ? '' : undefined}>
      <dt className={caption}>{label}</dt>
      <dd className={`${inset} ${textClasses('body')} flex min-h-control-md items-center wrap-anywhere`}>{value}</dd>
    </dl>
  )
}
