import { setupI18n } from '@lingui/core'
import { useMemo, useState, type ReactNode } from 'react'
import { IconSearch, IconX } from '@tabler/icons-react'
import en from '../../resources/i18n/en/filter.json'
import ru from '../../resources/i18n/ru/filter.json'
import { ButtonControl, InputControl, ToggleControl } from '../ui/ActionControls'
import { SelectControl } from '../ui/ChoiceControls'
import { CrmField } from '../ui/CrmField'
import { Tag } from '../ui/Tag'
import { FieldSet } from '../ui/field-presentation'
import { Modal } from '../ui/Modal'
import { SwitchControl } from '../ui/ValueControls'
import {
  attributes, combineFilter, conjunction, empty, encode, fits, group, hasOpaque, list, operand, restore, rule, terms,
  type Draft, type Preset,
} from './filter-model'
import { type Screen, useLabels } from './runtime'

function useFilterLabels(dark: boolean) {
  const ui = useLabels(dark)
  const locale = ui.i18n.locale === 'ru' ? 'ru' : 'en'
  const labels = useMemo(() => setupI18n({ locale, messages: { en, ru: ru satisfies typeof en } }), [locale])
  const f = (key: keyof typeof en) => labels._(key)
  return { ...ui, f, locale, operator: (name: string) => Object.hasOwn(en, name) ? f(name as keyof typeof en) : ui.t(name) }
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
  const { t, f, operator, input } = useFilterLabels(dark)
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
    const values = op === 'isNull' ? [] : draft.values.map(value => Object.hasOwn(attr.items, value) ? attr.items[value] :
      attr.kind === 'boolean' ? f(value === 'true' ? 'yes' : 'no') : value)
    return prefix + [attr.title, operator(op), values.join(', ')].filter(Boolean).join(' · ')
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
  const { t, input, primary, f, locale, operator } = useFilterLabels(dark)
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
  const names = Object.fromEntries(Array.from(fields, ([key, attr]) => [key, attr.title]))
  function select(title: string, items: Record<string, string>, selected: string, change: (key: string) => void) {
    return <CrmField widthUnits="full" standalone dark={dark} fieldType="enum" label={title}>
      {control => <SelectControl {...control} items={Object.keys(items)} itemLabels={items} value={selected || null}
        emptyLabel={f('select')} onValueChange={next => next && change(next)} />}
    </CrmField>
  }
  function render(draft: Draft, update: (next: Draft) => void, depth = 1, remove?: () => void): ReactNode {
    const add = (child: Draft) => update(draft.kind === 'group' ? { ...draft, args: [...draft.args, child] } : group([draft, child]))
    const nestedDepth = depth + Number(draft.negated)
    return <div key={draft.id} className="grid min-w-0 gap-2 rounded border border-divider p-2">
      <div className="flex flex-wrap items-end gap-2">
        {draft.kind === 'group' && select(f('match'), { and: f('and'), or: f('or') }, draft.op,
          op => update({ ...draft, op: op === 'or' ? 'or' : 'and' }))}
        <ToggleControl label={f('negate')} appearance={input} pressed={draft.negated}
          onPressedChange={negated => update({ ...draft, negated })} />
        {first && (depth === 1 || draft.kind === 'group') && <>
          <ButtonControl label={f('add')} appearance={input} disabled={nestedDepth >= 10} onClick={() => add(rule(first))} />
          <ButtonControl label={f('group')} appearance={input} disabled={nestedDepth >= 9} onClick={() => add(group([rule(first)]))} />
        </>}
        {remove && <ButtonControl label={f('remove')} appearance={input} onClick={remove} />}
      </div>
      {draft.kind === 'saved' && <details><summary>{f('saved')}</summary>
        <code className="break-all">{JSON.stringify(draft.original)}</code></details>}
      {draft.kind === 'group' && draft.args.map((child, i) => render(child,
        next => update({ ...draft, args: draft.args.map((arg, j) => i === j ? next : arg) }), nestedDepth + 1,
        draft.args.length > 1 ? () => update({ ...draft, args: draft.args.filter((_, j) => i !== j) }) : undefined))}
      {draft.kind === 'rule' && <div className="grid min-w-0 items-start gap-2 sm:grid-cols-3">
        {select(t('field'), names, draft.attr.key, key => {
          const attr = fields.get(key)
          if (attr && attr !== draft.attr) update({ ...rule(attr), id: draft.id, negated: draft.negated })
        })}
        {select(t('operator'), Object.fromEntries(draft.attr.ops.map(op => [op, operator(op)])),
          draft.op, op => update({ ...draft, op, values: list(op) ? draft.values : draft.values.slice(0, 1) }))}
        {draft.op !== 'isNull' && <div className="grid min-w-0 gap-2">
          {draft.values.map((text, i) => {
            const { kind, items } = draft.attr
            const change = (next: string) => update({ ...draft, values: draft.values.map((v, j) => j === i ? next : v) })
            return <div key={i} className="grid min-w-0 gap-1">
              {Object.keys(items).length ? select(t('value'), items, text, change) :
                <CrmField widthUnits="full" standalone dark={dark} fieldType={kind} label={t('value')}>
                  {control => kind === 'boolean' ? <SwitchControl {...control} appearance={{ ...input, variant: 'ghost' }}
                    checked={text === 'true'} onCheckedChange={v => change(String(v))} /> :
                    <InputControl {...control} type={kind === 'date' ? 'date' : 'text'} value={text} onValueChange={change} />}
                </CrmField>}
              {text && operand(draft.attr, text) === undefined && <span role="alert">{f('invalid')}</span>}
              {draft.values.length > 1 && <ButtonControl label={f('remove')} appearance={input}
                onClick={() => update({ ...draft, values: draft.values.filter((_, j) => i !== j) })} />}
            </div>
          })}
          {list(draft.op) && <ButtonControl label={f('addValue')} appearance={input} disabled={draft.values.length >= 2048}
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
            <ButtonControl label={f('append')} appearance={input}
              disabled={!preset || quick.some(item => item.id === choice) || !!root && !blank && !result}
              onClick={() => addPreset(false)} />
            <ButtonControl label={f('replace')} appearance={input} disabled={!preset} onClick={() => addPreset(true)} />
          </div>}
          {!!quick.length && <div className="flex flex-wrap gap-1">
            <AppliedTags dark={dark} active={quick} change={setQuick} />
          </div>}
          {outdated && <span role="alert">{t('missingView')}</span>}
          {root ? render(root, next => { setManualEdit(true); setRoot(next) }) :
            first ? <ButtonControl label={f('add')} appearance={input}
              onClick={() => { setManualEdit(true); setRoot(rule(first)) }} /> : t('noFields')}
        </div>
        {overLimit && <span role="alert">{f('limit')}</span>}
        <div className="flex flex-wrap gap-2">
          <ButtonControl label={t('apply')} appearance={{ ...primary, size: 'md' }}
            disabled={outdated || !!root && !result || !combined || overLimit}
            onClick={() => quick.length ? onApply(result, quick) : onApply(result)} />
          <ButtonControl label={t('clear')} appearance={input} onClick={() => onApply()} />
          <ButtonControl label={t('cancel')} appearance={input} onClick={onClose} />
        </div>
      </div>
    </Modal>
  </FieldSet>
}
