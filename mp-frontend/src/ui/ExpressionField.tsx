import { IconMathFunction } from '@tabler/icons-react'
import type { editor } from 'monaco-editor/editor/editor.api.js'
import { useId, useLayoutEffect, useRef, useState, type ReactElement } from 'react'
import { ToggleControl, clearAction } from './ActionControls'
import { SubstitutionCombobox, type SubstitutionInput } from './SubstitutionCombobox'
import { ControlGroup } from './ControlGroup'
import { ExpressionMenu, expressionAction } from './ExpressionMenu'
import { applyExpressionEdit, useExpressionView } from './ExpressionView'
import { MonacoInput, useMonacoDraft } from './MonacoInput'
import { buttonTone } from './button-preview'
import { CrmField, type FieldControl } from './CrmField'
import { useFieldContent } from './field-presentation'
import { expressionInsertion, type ExpressionItem, type ExpressionLeaf } from './expression'

type Props = {
  value: string
  onValueChange: (source: string) => void
  fields: readonly ExpressionItem[]
  formulas: ExpressionItem
  clearLabel: string
  insertLabel: string
  fxLabel: string
  template?: boolean
  filter?: {
    emptyLabel: string
    fx: boolean
    onFxChange: (active: boolean) => void
    allowFx?: boolean
    input?: SubstitutionInput
    literal?: (control: FieldControl, inputId: string) => ReactElement
  }
}

export function ExpressionField({ fieldType, label, dark, disabled, required, widthUnits, ...props }: Props & {
  fieldType: string
  label: string
  dark: boolean
  disabled?: boolean
  required?: boolean
  widthUnits?: 'full'
}) {
  const inputId = useId()
  return (
    <CrmField standalone controlId={inputId} widthUnits={widthUnits} fieldType={fieldType}
      label={label} dark={dark} disabled={disabled} required={required}>
      {control => <ExpressionControl {...control} inputId={inputId} {...props} />}
    </CrmField>
  )
}

function ExpressionControl({
  appearance, disabled, inputId, label, value, onValueChange, fields, formulas, insertLabel, clearLabel, fxLabel, filter, template,
}: Props & FieldControl & { inputId: string }) {
  const [control, setControl] = useState<editor.IStandaloneCodeEditor | null>(null)
  const [hover, setHover] = useState(false)
  const focusAfterSwitch = useRef(false)
  const combo = useRef<HTMLInputElement>(null)
  const draft = useMonacoDraft()
  const fx = filter?.fx ?? true
  // Monaco's hidden textarea holds only part of the model. Free filter
  // text can also be present without a selected combobox option.
  useFieldContent({ filled: !!value || (!fx && !!filter?.input?.text) })
  const items = [formulas, ...fields]
  const activeTone = buttonTone(appearance.dark, 'teal')

  // Wait for the active input, including a lazy or Strict Mode remount.
  // Restore focus before the projection interprets a saved caret inside a tag.
  useLayoutEffect(() => {
    if (fx && !control) return
    if (fx && control && !draft.current?.view) {
      const model = control.getModel()
      if (model) control.setPosition(model.getFullModelRange().getEndPosition())
    }
    if (!focusAfterSwitch.current) return
    focusAfterSwitch.current = false
    if (fx) control?.focus()
    else (combo.current ?? document.getElementById(inputId))?.focus()
  }, [fx, control, draft, inputId, !!filter?.literal])

  const projection = useExpressionView(fx ? control : null, value, items, appearance.dark, template)

  function insert(item: ExpressionLeaf) {
    const model = control?.getModel()
    if (!control || !model || disabled) return
    const selection = control.getSelection()
    if (!selection) return
    const change = expressionInsertion(model.getValue(),
      model.getOffsetAt(selection.getStartPosition()), model.getOffsetAt(selection.getEndPosition()), item, template)
    applyExpressionEdit(control, change)
    control.focus()
  }

  function group(entry: ReactElement, search: ReactElement) {
    return (
      <ControlGroup label={label} appearance={appearance} disabled={disabled} growIndex={0} detached
        className="crm-expression items-stretch! [&>div>button]:h-auto! [&>div>button]:self-stretch">
        {entry}
        {search}
        {!template && filter?.allowFx !== false && <ToggleControl label={fxLabel} leading={<IconMathFunction />} iconOnly pressed={fx}
          appearance={{ ...expressionAction(appearance), tone: hover && !disabled ? activeTone : 'content' }}
          activeTone={activeTone} activeVariant="soft"
          onPointerEnter={event => setHover(event.pointerType !== 'touch')} onPointerLeave={() => setHover(false)}
          onPressedChange={next => {
            if (filter) {
              focusAfterSwitch.current = true
              filter.onFxChange(next)
            } else control?.focus()
          }} />}
      </ControlGroup>
    )
  }

  if (filter && !fx) {
    if (filter.literal) return group(
      filter.literal({ appearance, disabled, label }, inputId),
      <ExpressionMenu label={insertLabel} appearance={appearance} items={fields}
        onPick={item => { focusAfterSwitch.current = true; onValueChange('{' + item.key + '}') }} />,
    )
    return (
      <SubstitutionCombobox input={filter.input} inputId={inputId} inputRef={combo} label={label} appearance={appearance} disabled={disabled}
        fields={fields} value={value} onValueChange={onValueChange} insertLabel={insertLabel}
        clearLabel={clearLabel} emptyLabel={filter.emptyLabel} renderGroup={group} />
    )
  }

  return group(
    <MonacoInput inputId={inputId} label={label} appearance={appearance} value={value}
      trailingAction={clearAction({ label: clearLabel, onClear: () => {
        if (control) applyExpressionEdit(control, { start: 0, end: value.length, text: '', caret: 0 })
        else onValueChange('')
      } }, value)}
      expressionItems={template ? undefined : items} draft={filter ? draft : undefined} onReady={setControl} projection={projection} onValueChange={onValueChange} />,
    <ExpressionMenu label={insertLabel} appearance={appearance} items={items} disabled={!control} onPick={insert} />,
  )
}
