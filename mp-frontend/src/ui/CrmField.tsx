import { Field } from '@base-ui/react/field'
import { useRef, useState, type ReactElement, type ReactNode } from 'react'
import { CopyFieldValue, FieldControlHelp, FieldHelp } from './FieldActions'
import { Hint } from './Hint'
import { EditableField } from './field-edit'
import { FieldContent, useFieldPresentation, type FieldCopyLabels, type FieldSummary } from './field-presentation'
import { defaultAppearance, type ControlAppearance } from './control-appearance'
import { textClasses } from './typography'
import { buttonTone } from './button-preview'

const dim = 'data-disabled:grayscale data-disabled:opacity-50 data-disabled:[&_.control-frame]:text-content data-disabled:[&_.tag-frame]:text-content data-disabled:[&_.control-frame]:opacity-100'
const inset = 'px-inset-md'

// The field owns the stroke across all segments and collection rows. Headings,
// documents, files and other special layouts own their presentation.
const entryTypes = new Set([
  'text', 'short_text', 'long_text', 'password', 'email', 'url', 'phone', 'contact', 'uuid', 'json',
  'integer', 'decimal', 'currency', 'date', 'time', 'datetime', 'duration', 'dateRange', 'datetimeRange',
  'enum', 'multi_enum', 'boolean', 'relation', 'relation_many', 'parent', 'parent_many',
  'string_array', 'multi_email', 'multi_url', 'multi_phone', 'multi_contact',
  'dynamicFilter', 'formulaEditor', 'wrappedExpression',
])

function caption(linear: boolean, issue?: string) {
  const alignment = linear ? 'justify-start' : 'justify-between'
  const color = issue ? 'text-danger' : 'text-muted'
  return `relative flex min-w-0 items-center gap-1 ${color} ${inset} ${alignment} ${textClasses('small', linear ? 'sm' : 'xs')}`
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
  appearance: ControlAppearance<'ghost' | 'none' | 'outline'>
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

// Reserve the full mask and both actions even when the value is empty.
function dateMaskWidth(fieldType: string) {
  switch (fieldType) {
    case 'date': return { width: 'w-field-date', minimum: 'min-w-field-date' }
    case 'datetime': return { width: 'w-field-datetime', minimum: 'min-w-field-datetime' }
    case 'dateRange': return { width: 'w-field-date-range', minimum: 'min-w-field-date-range' }
    case 'datetimeRange': return { width: 'w-field-datetime-range', minimum: 'min-w-field-datetime-range' }
  }
}

export function CrmField({ widthUnits, controlId, hideLabel, outline = 'focus', standalone = false, label, fieldType,
  description, issue, warning, copy, dark, required, disabled = false, children }: Props & {
  controlId?: string
  hideLabel?: boolean
  outline?: 'focus' | 'always' | 'underline'
  standalone?: boolean
  dark: boolean
  required?: boolean
  children: (control: FieldControl) => ReactNode
}) {
  const { linear, stretch, admin, describe, copy: defaultCopy } = useFieldPresentation()
  const control = useRef<HTMLDivElement>(null)
  const [{ filled, copyText }, publish] = useState<FieldSummary>({ filled: false })
  const copyLabels = copy ?? defaultCopy
  const entry = (outline === 'underline' || outline === 'focus' && !hideLabel) &&
    entryTypes.has(fieldType.replace(/\[\]$/, ''))
  const className = frame(linear && !hideLabel, widthUnits) + (entry ? ' crm-entry' : '')
  function contents(editing: boolean, saveError?: string, localWarning?: string) {
    const problem = issue || saveError
    const outlined = !entry && (admin || outline === 'always' || !!problem)
    const plain = entry || (editing && !disabled)
    const appearance: FieldControl['appearance'] = {
      ...defaultAppearance, dark, variant: outlined ? 'outline' : plain ? 'none' : 'ghost',
      border: { ...defaultAppearance.border, width: 1, alpha: outlined ? 100 : 0, tone: problem ? buttonTone(dark, 'red') : undefined },
    }
    const viewCopy = editing || admin || disabled || !copyLabels ? undefined : copyLabels
    const reserveCopy = editing && linear && !stretch && !admin && !disabled && !!copyLabels
    const mask = linear ? dateMaskWidth(fieldType) : undefined
    const width = linear && !stretch ? mask?.width ?? (filled || fieldType === 'phone' ? 'w-fit' : 'w-field-empty') : 'w-full'
    return (
      <>
        {(!hideLabel || description || describe || problem || localWarning || warning) && <div data-field-caption="" className={caption(linear, problem)}>
          {!hideLabel && <Hint onlyOverflow content={label} trigger={
            <Field.Label className="min-w-0 truncate" {...(controlId ? { htmlFor: controlId } : {})}>
              <span>{label}</span>{required && <span aria-hidden className="ms-1">*</span>}
            </Field.Label>
          } />}
          <FieldControlHelp beside={linear ? control : undefined} description={description ?? describe?.(fieldType)} issue={problem} warning={localWarning ?? warning} />
        </div>}
        <div ref={control} data-field-controls={standalone ? undefined : ''} data-field-entry={entry ? '' : undefined}
          onFocusCapture={entry && !linear ? event => { event.currentTarget.dataset.fieldEngaged = '' } : undefined}
          data-field-value={filled ? '' : undefined} className={`min-w-0 max-w-full ${width} ${mask ? 'overflow-x-auto' : ''}`}>
          <div className={`flex items-start ${mask?.minimum ?? ''}`}>
            <div className="flex min-w-0 flex-auto flex-col">
              <FieldContent.Provider value={{ publish, copy: viewCopy, reserveCopy }}>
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
  copyText = typeof value === 'string' ? value : undefined, framed = false, hideLabel, trailing }: Props & {
    value: string | ReactElement; copyText?: string; framed?: boolean; hideLabel?: boolean; trailing?: ReactNode
  }) {
  const { linear, stretch, admin, describe, copy: defaultCopy } = useFieldPresentation()
  const copyLabels = copy ?? defaultCopy
  const control = useRef<HTMLElement>(null)
  const width = framed || (linear && stretch) ? 'w-full justify-between' : 'w-fit'
  const outline = framed ? 'cursor-default rounded-md inset-ring inset-ring-control-border text-muted' : ''
  return (
    <dl className={frame(linear && !hideLabel, widthUnits)} data-field-type={fieldType} data-disabled={disabled ? '' : undefined}
      data-field-mode={admin ? 'edit' : 'view'} data-readonly="" data-field-layout={linear ? 'linear' : 'tile'} data-field-usage={admin ? 'admin' : 'card'}>
      <dt data-field-caption="" className={caption(linear, issue)}>
        {hideLabel ? <span className="sr-only">{label}</span> : <Hint onlyOverflow content={label} trigger={<span className="truncate">{label}</span>} />}
        <FieldHelp beside={linear ? control : undefined} description={description ?? describe?.(fieldType)} issue={issue} warning={warning} />
      </dt>
      <dd ref={control} data-field-controls="" className={`${inset} ${textClasses('body')} flex min-h-control-md min-w-0 max-w-full items-center gap-1 ${width} ${outline}`}>
        {typeof value === 'string'
          ? <Hint onlyOverflow content={value} trigger={<span className={linear ? 'truncate' : 'wrap-anywhere'}>{value}</span>} />
          : value}
        {trailing}
        {!admin && !disabled && copyText && copyLabels && <CopyFieldValue value={copyText} labels={copyLabels} />}
      </dd>
    </dl>
  )
}
