import { Field } from '@base-ui/react/field'
import type { ReactNode } from 'react'
import { EditableField } from './field-edit'
import { defaultAppearance, type ControlAppearance } from './control-appearance'
import { textClasses } from './typography'

function tile(widthUnits: 1 | 1.5 = 1) {
  // The two outer margins are part of the 320px grid unit.
  const width = widthUnits === 1.5 ? 'w-117.5' : 'w-77.5'
  // Dim the whole tile once, including its caption, embedded tags and nested groups.
  return `m-1.25 ${width} min-w-0 max-w-full px-1.25
  data-disabled:grayscale data-disabled:opacity-50 data-disabled:[&_.control-frame]:text-content data-disabled:[&_.tag-frame]:text-content data-disabled:[&_.control-frame]:opacity-100`
}

const inset = 'px-inset-md'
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
  widthUnits?: 1 | 1.5
  disabled?: boolean
}

export function TiledField({ widthUnits, controlId, outline = 'focus', standalone = false, label, fieldType, dark, required, disabled = false, children }: Tile & {
  controlId?: string
  outline?: 'focus' | 'always'
  standalone?: boolean
  dark: boolean
  required?: boolean
  children: (control: TileControl) => ReactNode
}) {
  function contents(editing: boolean) {
    const outlined = outline === 'always' || (editing && !disabled)
    const appearance: TileControl['appearance'] = {
      ...defaultAppearance, dark, variant: outlined ? 'outline' : 'ghost',
      border: { ...defaultAppearance.border, width: 1, alpha: outlined ? 100 : 0 },
    }
    return (
      <>
        <Field.Label className={caption} {...(controlId ? { htmlFor: controlId } : {})}>
          <span>{label}</span>{required && <span aria-hidden className="ms-1">*</span>}
        </Field.Label>
        <div data-field-controls={standalone || editing ? undefined : ''} className="flex min-w-0 flex-col">
          {children({ label, appearance, required, disabled })}
        </div>
      </>
    )
  }
  // Standalone administrative editors own their keyboard and commit behavior.
  if (standalone) return (
    <Field.Root disabled={disabled} className={tile(widthUnits)} data-field-type={fieldType}>{contents(false)}</Field.Root>
  )
  return <EditableField disabled={disabled} className={tile(widthUnits)} fieldType={fieldType}>{contents}</EditableField>
}

export function TiledValue({ label, fieldType, value, disabled, widthUnits }: Tile & { value: string }) {
  return (
    <dl className={tile(widthUnits)} data-field-type={fieldType} data-disabled={disabled ? '' : undefined}>
      <dt className={caption}>{label}</dt>
      <dd className={`${inset} ${textClasses('body')} flex min-h-control-md items-center wrap-anywhere`}>{value}</dd>
    </dl>
  )
}
