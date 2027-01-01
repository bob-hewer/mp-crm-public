import { useMutation } from '@tanstack/react-query'
import { parsePhoneNumberFromString } from 'libphonenumber-js'
import { EditCancelled } from '../compare-edit'
import { useEditConflict } from '../ui/EditConflict'
import { PatchConfirmed } from './card-navigation'
import { useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { createRecordPatcher, RecordRequestError, recordNeedsReload, type RecordRow, type RecordValues } from '../records'
import { InputControl, type InputControlProps } from '../ui/ActionControls'
import { FieldHelp } from '../ui/FieldActions'
import { withUrlScheme } from '../ui/UrlControl'
import { urlPrefix } from '../ui/contact-value'
import { defaultAppearance } from '../ui/control-appearance'
import { Alert } from '../ui/feedback/Feedback'
import { describeIssue, fieldFeedback } from '../ui/feedback/messages'
import { checkInput } from '../ui/feedback/validation'
import { useDraftGuard } from '../unsaved'
import { usePhoneRegions, type useFieldDisplay } from './field-display'
import { useInputLabels } from './input-labels'
import { quiet, type Screen, useCapabilities, useLabels } from './runtime'
import { fieldVisible, label, type FieldInfo } from './schema'

type Target = {
  id: string; version: number; column: string; attribute: string; original: string; base: RecordValues
}

const inputModes = new Map<string, InputControlProps['inputMode']>([
  ['short_text', 'text'], ['email', 'email'], ['phone', 'tel'], ['url', 'url'],
  ['integer', 'numeric'], ['decimal', 'decimal'], ['duration', 'numeric'],
])

function inputValue(type: string, text: string, original: string, defaultCountry: ReturnType<typeof usePhoneRegions>['defaultCountry']) {
  if (type === 'url') return withUrlScheme(text.trim(), urlPrefix.exec(original)?.[1])
  if (type !== 'phone') return text
  if (!text.trim()) return ''
  const number = parsePhoneNumberFromString(text.trim(), { defaultCountry, extract: false })
  // Extensions cannot be stored in an E.164 attribute. Leave them for validation.
  return number && !number.ext ? number.number : text
}

function editable(field: FieldInfo, row: RecordRow, column: string) {
  const state = row.ruleStates?.[column]
  const [attribute] = field.attributes
  return inputModes.has(field.component ?? field.type) && !column.includes('.') &&
    field.update && !field.calculated && !field.multiple && !field.relation &&
    fieldVisible(field, 'inlineEditable') && state?.editable !== false && state?.visible !== false &&
    field.attributes.length === 1 && attribute.role === 'value' && Object.hasOwn(row.values, attribute.key)
}

// Keep the original write version above the virtual rows. The mounted input
// owns typing, so a keystroke never re-renders the grid or starts a fetch.
export function useTableCell(screen: Screen & { display: ReturnType<typeof useFieldDisplay> }) {
  const { schema, dark, csrfToken } = screen
  const confirmPatch = useContext(PatchConfirmed)
  const { t, problem, i18n } = useLabels(dark)
  const { choose, dialog } = useEditConflict(dark, i18n.locale)
  const { feedback, t: fieldText } = useInputLabels()
  const [target, select] = useState<Target>()
  const { defaultCountry: country } = usePhoneRegions(target && schema.fields[target.column])
  const anchor = useRef<HTMLDivElement>(null)
  const explanation = useId()
  const [issue, invalidate] = useState<string>()
  const [failure, report] = useState<string>()
  const value = useRef('')
  const writing = useRef(false)
  function close() {
    select(undefined)
    invalidate(undefined)
    report(undefined)
    save.reset()
  }
  const save = useMutation({
    ...quiet,
    mutationFn: ({ id, version, changes, base, column, row }: Target & { changes: RecordValues; row: RecordRow }) => {
      const patch = createRecordPatcher({ object: schema.object, id, version, csrfToken }, undefined, undefined, confirmPatch)
      patch.observe(row)
      const field = schema.fields[column]
      return patch(changes, { base, field: column, label: label(column, field), choose,
        display: values => screen.display(field, values, column) })
    },
    onSuccess: close,
    onError(error, { column, id, attribute }) {
      if (error instanceof EditCancelled) return
      const field = error instanceof RecordRequestError && error.status === 400 && fieldFeedback(error.issues, {
        object: schema.object, id, field: column, attributes: [attribute],
      }, feedback).issue
      if (field) invalidate(field)
      else report(problem(error))
    },
    onSettled() { writing.current = false },
  })

  // Once submitted, the command owns its outcome. A live revocation can
  // invalidate the whole view before a minimal receipt reaches the browser.
  const grants = useCapabilities(screen, target && !save.isPending ? [target.id] : [], false, target?.version)
  const allowed = !!target && (save.isPending || !grants.isError && grants.data.some(item =>
    item.id === target.id && item.version === target.version && item.actions.includes('update')))
  useDraftGuard(!!target && !!allowed)

  useEffect(() => {
    if (!target || allowed) return
    if (!grants.isPending) {
      select(undefined)
      invalidate(undefined)
      report(grants.isError ? problem(grants.error) : t('denied'))
      return
    }
    // A late permission response must never pull focus back from a new click.
    const abandon = () => select(undefined)
    const cancel = (event: KeyboardEvent) => {
      if (event.key === 'Escape' || event.key === 'Tab') abandon()
    }
    document.addEventListener('pointerdown', abandon)
    document.addEventListener('keydown', cancel)
    return () => {
      document.removeEventListener('pointerdown', abandon)
      document.removeEventListener('keydown', cancel)
    }
  }, [target, grants.isPending, grants.isError, allowed])

  function activate(row: RecordRow, column: string) {
    const field = schema.fields[column]
    if (target || !field || !editable(field, row, column)) return
    const attribute = field.attributes[0].key
    return () => {
      const original = screen.display(field, row.values, column)
      report(undefined)
      value.current = original
      select({ id: row.id, version: row.version, column, attribute, original, base: { [attribute]: row.values[attribute] } })
    }
  }

  function render(row: RecordRow, column: string, content: ReactNode) {
    if (!target || !allowed || target.id !== row.id || target.column !== column) return content
    const field = schema.fields[column]
    if (!editable(field, row, column)) return content
    const type = field.component ?? field.type
    const required = row.ruleStates?.[column]?.required ?? field.settings?.required === true
    function commit() {
      if (!target || writing.current || recordNeedsReload(save.error)) return
      if (value.current === target.original) return close()
      const input = inputValue(type, value.current, target.original, country)
      const result = checkInput({ type, settings: { ...field.settings, required } }, input)
      if (result.status === 'invalid' || result.status === 'incomplete') return invalidate(describeIssue(result, feedback))
      const next = result.status === 'ok' ? result.value : input
      if (next === row.values[target.attribute]) return close()
      writing.current = true
      save.mutate({ ...target, row, changes: { [target.attribute]: next } })
    }
    return <div ref={anchor} data-field-type={type} className="h-lh">
      <InputControl autoFocus label={label(column, field)} appearance={{ ...defaultAppearance, dark, variant: 'none', size: 'sm', fontSize: 'sm' }}
        inputMode={inputModes.get(type)} defaultValue={value.current} readOnly={save.isPending}
        aria-invalid={!!issue} aria-describedby={issue ? explanation : undefined}
        endContent={issue && <FieldHelp beside={anchor} side="bottom" issue={issue} />}
        frameClassName="h-full! p-0! align-top! text-inherit! leading-[inherit]! transition-none!" className="h-auto! leading-[inherit]!" autoComplete="off"
        onValueChange={text => {
          value.current = text
          if (issue) invalidate(undefined)
          if (failure && !recordNeedsReload(save.error)) report(undefined)
        }}
        onBlur={() => { if (!issue && !failure) commit() }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || !['Escape', 'Enter'].includes(event.key)) return
          event.preventDefault()
          event.stopPropagation()
          if (event.key === 'Enter') commit()
          else if (!writing.current) close()
        }} />
      {issue && <span id={explanation} className="sr-only" role="alert">{issue}</span>}
    </div>
  }

  const error = failure && <Alert dark={dark} tone="error" title={failure}
    dismiss={{ label: fieldText('cancelCell'), onClick: close }} />
  return { activate, render, error: dialog ?? error }
}
