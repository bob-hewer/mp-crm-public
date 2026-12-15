import { setupI18n } from '@lingui/core'
import { useContext, useMemo, useState, type ReactNode } from 'react'
import { IconSearch, IconX } from '@tabler/icons-react'
import en from '../../resources/i18n/en/filter.json'
import ru from '../../resources/i18n/ru/filter.json'
import { ButtonControl, dialogSecondary, InputControl, ToggleControl } from '../ui/ActionControls'
import { SelectControl } from '../ui/ChoiceControls'
import { CalendarControl } from '../ui/CalendarControl'
import { calendarFormats } from '../ui/calendar-values'
import { CrmField, type FieldControl } from '../ui/CrmField'
import { ExpressionField } from '../ui/ExpressionField'
import { Alert } from '../ui/feedback/Feedback'
import type { ExpressionItem } from '../ui/expression'
import { Tag } from '../ui/Tag'
import { FieldSet } from '../ui/field-presentation'
import { Modal } from '../ui/Modal'
import { SwitchControl } from '../ui/ValueControls'
import {
  allowFx, attributes, combineFilter, compatible, conjunction, contextChoices, empty, encode, fits, group, hasFormula, hasOpaque,
  list, literalType, operand, parseFilterTime, restore, rule, terms, type Attribute, type ContextValue, type Draft, type Preset,
} from './filter-model'
import { useExpressionCatalog } from './expression-catalog'
import { localDateTime } from './field-display'
import { useInputLabels } from './input-labels'
import { PreferencesContext } from './preferences'
import { type Screen, useLabels } from './runtime'

function useFilterLabels(dark: boolean) {
  const ui = useLabels(dark)
  const locale: 'ru' | 'en' = ui.i18n.locale === 'ru' ? 'ru' : 'en'
  const labels = useMemo(() => setupI18n({ locale, messages: { en, ru: ru satisfies typeof en } }), [locale])
  const f = (key: keyof typeof en) => labels._(key)
  const operator = (name: string) => Object.hasOwn(en, name) ? f(name as keyof typeof en) : ui.t(name)
  function contextLabel(value: ContextValue) {
    const zone = value.context === 'actor' || value.context === 'now' ? undefined : value.timeZone ?? 'UTC'
    return [f(value.context), zone].filter(Boolean).join(' · ')
  }
  return { ...ui, f, locale, operator, contextLabel } as const
}

function AppliedTags({ dark, active, change }: { dark: boolean; active: Preset[]; change: (next: Preset[]) => void }) {
  const { t, input } = useLabels(dark)
  return active.map(preset => <Tag key={preset.id} shape="pill" label={preset.name}
    appearance={{ ...input, size: 'sm', fontSize: 'sm', variant: 'soft', tone: 'accent' }}
    trailingAction={{ label: t('remove') + ' · ' + preset.name, icon: <IconX />,
      onClick: () => change(active.filter(item => item.id !== preset.id)) }} />)
}

type Changes = { filter?: object; search?: string; quick?: Preset[] }

export function FilterTags({ dark, schema, value, favorites, active, search, change, edit }: Pick<Screen, 'dark' | 'schema'> & {
  value?: object; favorites: Preset[]; active: Preset[]; search?: string
  change: (patch: Changes) => void; edit: () => void
}) {
  const { t, f, operator, input, locale, contextLabel } = useFilterLabels(dark)
  const { timeZone } = useContext(PreferencesContext)
  const fields = useMemo(() => attributes(schema), [schema])
  const manual = useMemo(() => terms(value).map(term => restore(term, fields)), [fields, value])
  const choices = manual.some(hasOpaque) ? [] : favorites.filter(item =>
    !active.some(preset => preset.id === item.id) && item.filter !== value)
  if (!choices.length && !manual.length && !search && !active.length) return null
  const appearance = { ...input, size: 'sm', fontSize: 'sm', variant: 'soft', tone: 'accent' } as const
  function caption(draft: Draft): string {
    const prefix = draft.negated ? f('not') + ' ' : ''
    if (draft.kind === 'saved') return prefix + f('saved')
    if (draft.kind === 'group') return prefix + f(draft.op) + ' · ' + draft.args.length
    const { attr, op } = draft
    const values = op === 'isNull' ? [] : draft.rightFx ? [draft.rightExpression] :
      draft.context ? [contextLabel(draft.context)] : draft.rightField ? [draft.rightField.title] :
      draft.values.map(value => Object.hasOwn(attr.items, value) ? attr.items[value] :
        attr.kind === 'boolean' ? f(value === 'true' ? 'yes' : 'no') :
        attr.kind === 'date' ? calendarFormats[locale].display(value) :
        attr.kind === 'datetime' ? calendarFormats[locale].display(localDateTime(value, timeZone)) : value)
    return prefix + [draft.leftFx ? draft.leftExpression : attr.title, operator(op), values.join(', ')].filter(Boolean).join(' · ')
  }
  return <div role="group" aria-label={f('quickFilters')}
    className="flex max-h-32 shrink-0 flex-wrap items-center gap-1 overflow-y-auto px-(--shell-gutter) py-1">
    {choices.map(item => {
      const quick = [...active, item]
      const combined = combineFilter(value, quick)
      return <Tag key={item.id} shape="pill" label={item.name} appearance={{ ...appearance, variant: 'outline', tone: 'content' }}
        disabled={!!combined && !fits(combined)} onClick={() => change({ quick })} />
    })}
    {search && <Tag shape="pill" label={search} appearance={appearance} leading={<IconSearch />}
      trailingAction={{ label: t('clearSearch'), icon: <IconX />, onClick: () => change({ search: undefined }) }} />}
    {manual.map((draft, index) => {
      const title = caption(draft)
      return <Tag key={draft.id} shape="pill" label={title} appearance={appearance} onClick={edit}
        trailingAction={{ label: t('remove') + ' · ' + title, icon: <IconX />,
          onClick: () => change({ filter: conjunction(terms(value).filter((_, i) => i !== index)) }) }} />
    })}
    <AppliedTags dark={dark} active={active} change={quick => change({ quick })} />
  </div>
}

export function Filter({ dark, schema, value, presets = [], active = [], onClose, onApply }: Screen & {
  value?: object; presets?: Preset[]; active?: Preset[]
  onClose: () => void; onApply: (filter?: object, quick?: Preset[]) => void
}) {
  const { t, input, primary, f, locale, operator, contextLabel } = useFilterLabels(dark)
  const fields = useMemo(() => attributes(schema), [schema])
  const first = fields.values().next().value
  const [root, setRoot] = useState(() => value ? restore(value, fields) : !active.length && first ? rule(first) : undefined)
  const [manualEdit, setManualEdit] = useState(false)
  const [quick, setQuick] = useState(active)
  const [choice, choose] = useState('')
  const preset = presets.find(item => item.id === choice)
  const outdated = quick.some(item => !presets.some(next => next.id === item.id && next.version === item.version))
  const result = root && encode(root)
  const combined = combineFilter(result, quick)
  const overLimit = combined && !fits(combined)
  const blank = !value && !manualEdit
  function addPreset(replace: boolean) {
    if (!preset) return
    if (replace || blank) setRoot(undefined)
    setQuick(replace ? [preset] : [...quick, preset])
    choose('')
  }
  const { t: fieldText } = useInputLabels(locale)
  const { timeZone } = useContext(PreferencesContext)
  const catalog = useExpressionCatalog(hasFormula(root), 'sql')
  const choices = Array.from(fields.values())
  const entry = (attr: Pick<Attribute, 'key' | 'title'>): ExpressionItem => ({ key: attr.key, label: attr.title, kind: 'field', palette: 'sky' })
  const references = choices.map(entry)
  const expressions = choices.filter(attr => !attr.ops.includes('has') && attr.kind !== 'objectType').map(entry)
  const label = (caption: string, fx?: boolean, dynamic?: boolean) => ({
    clearLabel: fieldText('clear') + ' · ' + caption, fxLabel: fieldText('formulaMode'),
    insertLabel: dynamic && !fx ? f('insertValue') : fieldText(fx ? 'insertFormula' : 'insertField'),
  })
  function select(title: string, items: Record<string, string>, selected: string, change: (key: string) => void) {
    return <CrmField widthUnits="full" standalone dark={dark} fieldType="enum" label={title}>
      {control => <SelectControl {...control} items={Object.keys(items)} itemLabels={items} value={selected || null}
        emptyLabel={f('select')} onValueChange={next => next && change(next)} />}
    </CrmField>
  }
  function render(draft: Draft, update: (next: Draft) => void, depth = 1, remove?: () => void): ReactNode {
    const add = (child: Draft) => update(draft.kind === 'group' ? { ...draft, args: [...draft.args, child] } : group([draft, child]))
    const nestedDepth = depth + Number(draft.negated)
    const right = draft.kind === 'rule' ? choices.filter(attr => compatible(draft, attr)).map(entry) : []
    const dynamic = new Map<string, ContextValue>()
    if (draft.kind === 'rule') {
      for (const item of contextChoices(draft)) {
        dynamic.set('$context.' + item.context, draft.context?.context === item.context ? draft.context : item)
      }
    }
    right.unshift(...Array.from(dynamic, ([key, item]) => entry({ key, title: contextLabel(item) })))
    const selected = draft.kind === 'rule' ? draft.rightField : undefined
    if (selected?.linked) right.unshift(entry(selected))
    const selection = draft.kind === 'rule' && draft.context ? '$context.' + draft.context.context : selected?.key
    const fx = draft.kind === 'rule' && allowFx(draft.attr, draft.op)
    const result = draft.kind === 'rule' && draft.attr.kind === 'integer' ? 'decimal' : draft.kind === 'rule' ? draft.attr.kind : ''
    const formulas = catalog.formulas(fieldText('formula'), result)
    return <div key={draft.id} className="grid min-w-0 gap-2 rounded border border-divider p-2">
      <div className="flex flex-wrap items-end gap-2">
        {draft.kind === 'group' && select(f('match'), { and: f('and'), or: f('or') }, draft.op,
          op => update({ ...draft, op: op === 'or' ? 'or' : 'and' }))}
        <ToggleControl label={f('negate')} appearance={input} pressed={draft.negated}
          onPressedChange={negated => update({ ...draft, negated })} />
        {first && (depth === 1 || draft.kind === 'group') && <>
          <ButtonControl label={f('add')} appearance={dialogSecondary(dark)} disabled={nestedDepth >= 10} onClick={() => add(rule(first))} />
          <ButtonControl label={f('group')} appearance={dialogSecondary(dark)} disabled={nestedDepth >= 9} onClick={() => add(group([rule(first)]))} />
        </>}
        {remove && <ButtonControl label={f('remove')} appearance={dialogSecondary(dark)} onClick={remove} />}
      </div>
      {draft.kind === 'saved' && <details><summary>{f('saved')}</summary>
        <code className="break-all">{JSON.stringify(draft.original)}</code></details>}
      {draft.kind === 'group' && draft.args.map((child, i) => render(child,
        next => update({ ...draft, args: draft.args.map((arg, j) => i === j ? next : arg) }), nestedDepth + 1,
        draft.args.length > 1 ? () => update({ ...draft, args: draft.args.filter((_, j) => i !== j) }) : undefined))}
      {draft.kind === 'rule' && <div className="grid min-w-0 items-start gap-2 sm:grid-cols-3">
        <ExpressionField fieldType="dynamicFilter" widthUnits="full" dark={dark} label={t('field')} {...label(t('field'), draft.leftFx)}
          fields={draft.leftFx ? expressions : draft.attr.linked ? [entry(draft.attr), ...references] : references} formulas={formulas}
          value={draft.leftFx ? draft.leftExpression ?? '' : draft.unselected ? '' : '{' + draft.attr.key + '}'}
          filter={{ fx: !!draft.leftFx, allowFx: fx && !draft.context, emptyLabel: fieldText('empty'),
            onFxChange: leftFx => update({ ...draft, leftFx }) }}
          onValueChange={text => {
            if (draft.leftFx) return update({ ...draft, leftExpression: text })
            const key = text.slice(1, -1)
            const attr = key === draft.attr.key ? draft.attr : fields.get(key)
            if (!attr || attr === draft.attr) update({ ...draft, unselected: !attr })
            else update({ ...rule(attr), id: draft.id, negated: draft.negated })
          }} />
        {select(t('operator'), Object.fromEntries(draft.attr.ops
          .filter(op => !draft.leftFx || allowFx(draft.attr, op)).map(op => [op, operator(op)])),
          draft.op, op => {
            const next = { ...draft, op, values: list(op) ? draft.values : draft.values.slice(0, 1) }
            if (!allowFx(draft.attr, op)) next.rightFx = false
            if (next.rightField && !compatible(next, next.rightField)) next.rightField = undefined
            if (next.context && !contextChoices(next).some(item => item.context === next.context?.context)) next.context = undefined
            update(next)
          })}
        {draft.op !== 'isNull' && <div className="grid min-w-0 gap-2">
          {draft.values.map((text, i) => {
            if (selection && i) return null
            const { kind, items } = draft.attr
            const change = (next: string) => update({ ...draft, values: draft.values.map((v, j) => j === i ? next : v) })
            const literal = (control: FieldControl, id?: string) => {
              if (Object.keys(items).length) return <SelectControl {...control} items={Object.keys(items)}
                itemLabels={items} value={text || null} emptyLabel={f('select')} onValueChange={next => next && change(next)} />
              if (kind === 'boolean') return <SwitchControl {...control} appearance={{ ...control.appearance, variant: 'none' }} checked={text === 'true'}
                onCheckedChange={v => change(String(v))} />
              if (kind === 'date' || kind === 'datetime') return <CalendarControl {...control} kind={kind} locale={locale}
                t={fieldText} clearLabel={fieldText('clear')} value={kind === 'datetime' && operand(draft.attr, text) ?
                  localDateTime(text, timeZone) : text}
                onValueChange={next => change(kind === 'datetime' ? parseFilterTime(next, timeZone) : next)} />
              return <InputControl {...control} id={id} value={text} onValueChange={change}
                inputMode={kind === 'integer' ? 'numeric' : kind === 'decimal' ? 'decimal' : 'text'} />
            }
            return <div key={i} className="grid min-w-0 gap-1">
              {i === 0 && (fx || !!right.length) ?
                <ExpressionField fieldType="dynamicFilter" widthUnits="full" dark={dark} label={t('value')} {...label(t('value'), draft.rightFx, dynamic.size > 0)}
                  fields={draft.rightFx ? expressions : right} formulas={formulas}
                  value={draft.rightFx ? draft.rightExpression ?? '' : selection ? '{' + selection + '}' : ''}
                  filter={{ fx: !!draft.rightFx, allowFx: fx, emptyLabel: fieldText('empty'),
                    onFxChange: rightFx => update({ ...draft, rightFx }), literal: selection ? undefined : literal }}
                  onValueChange={value => {
                    if (draft.rightFx) return update({ ...draft, rightExpression: value })
                    const key = value.slice(1, -1)
                    update({ ...draft, context: dynamic.get(key),
                      rightField: key === selected?.key ? selected : fields.get(key) })
                  }} /> :
                <CrmField widthUnits="full" standalone dark={dark} fieldType={kind} label={t('value')}>{literal}</CrmField>}
              {!draft.rightField && draft.values.length > 1 && <ButtonControl label={f('remove')} appearance={dialogSecondary(dark)}
                onClick={() => update({ ...draft, values: draft.values.filter((_, j) => i !== j) })} />}
            </div>
          })}
          {!draft.rightFx && !selection && draft.values.some(text => text && operand(literalType(draft), text) === undefined)
            && <Alert tone="error" dark={dark} title={f('invalid')} />}
          {list(draft.op) && !draft.rightField && <ButtonControl label={f('addValue')} appearance={dialogSecondary(dark)} disabled={draft.values.length >= 2048}
            onClick={() => update({ ...draft, values: [...draft.values, empty(draft.attr)] })} />}
        </div>}
      </div>}
    </div>
  }
  return <FieldSet usage="admin" locale={locale}>
    <Modal open onClose={onClose} title={t('filter')}>
      <div className="flex max-h-[90dvh] w-[min(48rem,94vw)] max-w-full flex-col gap-3 p-3">
        <h2 className="font-semibold">{t('filter')}</h2>
        <div className="grid min-h-0 gap-2 overflow-auto">
          {!!presets.length && !(root && hasOpaque(root)) && <div className="flex flex-wrap items-end gap-2">
            {select(f('quick'), Object.fromEntries(presets.map(item => [item.id, item.name])), choice, choose)}
            <ButtonControl label={f('append')} appearance={dialogSecondary(dark)}
              disabled={!preset || quick.some(item => item.id === choice) || !!root && !blank && !result}
              onClick={() => addPreset(false)} />
            <ButtonControl label={f('replace')} appearance={dialogSecondary(dark)} disabled={!preset} onClick={() => addPreset(true)} />
          </div>}
          {!!quick.length && <div className="flex flex-wrap gap-1">
            <AppliedTags dark={dark} active={quick} change={setQuick} />
          </div>}
          {outdated && <Alert tone="error" dark={dark} title={t('missingView')} />}
          {hasFormula(root) && !!catalog.error && <Alert tone="error" dark={dark} title={t('error')} />}
          {root ? render(root, next => { setManualEdit(true); setRoot(next) }) :
            first ? <ButtonControl label={f('add')} appearance={dialogSecondary(dark)}
              onClick={() => { setManualEdit(true); setRoot(rule(first)) }} /> : t('noFields')}
        </div>
        {overLimit && <Alert tone="error" dark={dark} title={f('limit')} />}
        <div className="flex flex-wrap gap-2">
          <ButtonControl label={t('apply')} appearance={{ ...primary, size: 'md' }}
            disabled={outdated || !!root && !result || !combined || overLimit}
            onClick={() => quick.length ? onApply(result, quick) : onApply(result)} />
          <ButtonControl label={t('clear')} appearance={dialogSecondary(dark)} onClick={() => onApply()} />
          <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={onClose} />
        </div>
      </div>
    </Modal>
  </FieldSet>
}
