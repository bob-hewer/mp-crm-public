import { Field } from '@base-ui/react/field'
import { useRef, useState, type ReactNode } from 'react'
import { CopyFieldValue, FieldControlHelp, FieldHelp } from './FieldActions'
import { Hint } from './Hint'
import { EditableField } from './field-edit'
import { FieldContent, useFieldPresentation, type FieldCopyLabels, type FieldSummary } from './field-presentation'
import { defaultAppearance, type ControlAppearance } from './control-appearance'
import { textClasses } from './typography'
import { buttonTone } from './button-preview'

const dim = 'data-disabled:grayscale data-disabled:opacity-50 data-disabled:[&_.control-frame]:text-content data-disabled:[&_.tag-frame]:text-content data-disabled:[&_.control-frame]:opacity-100'
const inset = 'px-inset-md'

function caption(linear: boolean) {
  const alignment = linear ? 'justify-start' : 'justify-between'
  return `flex min-w-0 items-center gap-1 text-muted ${inset} ${alignment} ${textClasses('small', linear ? 'sm' : 'xs')}`
}

function frame(linear: boolean, widthUnits: Props['widthUnits'] = 1) {
  if (linear) return `grid w-full min-w-0 grid-cols-[min(var(--spacing-field-label),30%)_minmax(0,1fr)] items-center gap-x-1 px-1.25 ${dim}`
  if (widthUnits === 'full') return `w-full min-w-0 ${dim}`
  // The two outer margins are part of the 320px grid unit.
  const width = widthUnits === 1.5 ? 'w-117.5' : 'w-77.5'
  return `m-1.25 ${width} min-w-0 max-w-full px-1.25 ${dim}`
}

export type FieldControl = {
  label: string
  required?: boolean
  disabled?: boolean
  appearance: ControlAppearance<'ghost' | 'outline'>
}

type Props = {
  label: string
  fieldType: string
  widthUnits?: 1 | 1.5 | 'full'
  disabled?: boolean
  description?: string
  issue?: string
  warning?: string
  copy?: FieldCopyLabels | false
}

function controlWidth(fieldType: string, empty: boolean) {
  if (fieldType === 'date') return 'w-field-date'
  if (fieldType === 'datetime') return 'w-field-datetime'
  return empty ? 'w-field-empty' : 'w-fit'
}

export function CrmField({ widthUnits, controlId, outline = 'focus', standalone = false, label, fieldType,
  description, issue, warning, copy, dark, required, disabled = false, children }: Props & {
  controlId?: string
  outline?: 'focus' | 'always'
  standalone?: boolean
  dark: boolean
  required?: boolean
  children: (control: FieldControl) => ReactNode
}) {
  const { linear, stretch, admin, describe, copy: defaultCopy } = useFieldPresentation()
  const control = useRef<HTMLDivElement>(null)
  const [{ filled, copyText }, publish] = useState<FieldSummary>({ filled: false })
  const copyLabels = copy ?? defaultCopy
  const className = frame(linear, widthUnits)
  function contents(editing: boolean, saveError?: string) {
    const problem = issue || saveError
    const outlined = admin || outline === 'always' || (editing && !disabled) || !!problem
    const appearance: FieldControl['appearance'] = {
      ...defaultAppearance, dark, variant: outlined ? 'outline' : 'ghost',
      border: { ...defaultAppearance.border, width: 1, alpha: outlined ? 100 : 0, tone: problem ? buttonTone(dark, 'red') : undefined },
    }
    const viewCopy = editing || admin || disabled || !copyLabels ? undefined : copyLabels
    const width = linear && !stretch ? controlWidth(fieldType, !filled) : 'w-full'
    // Native date editors have several fixed-width segments. On narrow cards
    // scroll the whole mask, including its action, without clipping the time.
    const mask = linear && (fieldType === 'date' || fieldType === 'datetime')
    const minimum = fieldType === 'date' ? 'min-w-field-date' : 'min-w-field-datetime'
    return (
      <>
        <div className={caption(linear)}>
          <Hint onlyOverflow content={label} trigger={
            <Field.Label className="min-w-0 truncate" {...(controlId ? { htmlFor: controlId } : {})}>
              <span>{label}</span>{required && <span aria-hidden className="ms-1">*</span>}
            </Field.Label>
          } />
          <FieldControlHelp beside={linear ? control : undefined} description={description ?? describe?.(fieldType)} issue={problem} warning={warning} />
        </div>
        <div ref={control} data-field-controls={standalone ? undefined : ''} className={`min-w-0 max-w-full ${width} ${mask ? 'overflow-x-auto' : ''}`}>
          <div className={`flex items-start ${mask ? minimum : ''}`}>
            <div className="flex min-w-0 flex-auto flex-col">
              <FieldContent.Provider value={{ publish, copy: viewCopy }}>
                {children({ label, appearance, required, disabled })}
              </FieldContent.Provider>
            </div>
            {viewCopy && copyText &&
              <div className="flex min-h-control-md shrink-0 items-center"><CopyFieldValue value={copyText} labels={viewCopy} /></div>}
          </div>
        </div>
      </>
    )
  }
  // Standalone administrative editors own their keyboard and commit behavior.
  if (standalone) return (
    <Field.Root disabled={disabled} invalid={!!issue} className={className} data-field-type={fieldType} data-field-layout={linear ? 'linear' : 'tile'}
      data-field-mode="edit" data-field-usage="admin">{contents(true)}</Field.Root>
  )
  return <EditableField disabled={disabled} issue={issue} className={className} fieldType={fieldType}>{contents}</EditableField>
}

export function CrmValue({ label, fieldType, value, disabled, widthUnits, description, issue, warning, copy,
  framed = false, trailing }: Props & { value: string; framed?: boolean; trailing?: ReactNode }) {
  const { linear, stretch, admin, describe, copy: defaultCopy } = useFieldPresentation()
  const copyLabels = copy ?? defaultCopy
  const control = useRef<HTMLElement>(null)
  const width = framed || (linear && stretch) ? 'w-full justify-between' : 'w-fit'
  const outline = framed ? 'cursor-default rounded-md inset-ring inset-ring-control-border text-muted' : ''
  return (
    <dl className={frame(linear, widthUnits)} data-field-type={fieldType} data-disabled={disabled ? '' : undefined}
      data-field-mode={admin ? 'edit' : 'view'} data-readonly="" data-field-layout={linear ? 'linear' : 'tile'} data-field-usage={admin ? 'admin' : 'card'}>
      <dt className={caption(linear)}>
        <Hint onlyOverflow content={label} trigger={<span className="truncate">{label}</span>} />
        <FieldHelp beside={linear ? control : undefined} description={description ?? describe?.(fieldType)} issue={issue} warning={warning} />
      </dt>
      <dd ref={control} data-field-controls="" className={`${inset} ${textClasses('body')} flex min-h-control-md min-w-0 max-w-full items-center gap-1 ${width} ${outline}`}>
        <Hint onlyOverflow content={value} trigger={<span className={linear ? 'truncate' : 'wrap-anywhere'}>{value}</span>} />
        {trailing}
        {!admin && !disabled && value && copyLabels && <CopyFieldValue value={value} labels={copyLabels} />}
      </dd>
    </dl>
  )
}
