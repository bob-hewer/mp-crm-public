import { setupI18n } from '@lingui/core'
import { useMemo, useState, type ReactNode } from 'react'
import { z } from 'zod'
import en from '../../resources/i18n/en/filter.json'
import ru from '../../resources/i18n/ru/filter.json'
import { ButtonControl, InputControl, ToggleControl } from '../ui/ActionControls'
import { SelectControl } from '../ui/ChoiceControls'
import { CrmField } from '../ui/CrmField'
import { checkInput } from '../ui/feedback/validation'
import { FieldSet } from '../ui/field-presentation'
import { Modal } from '../ui/Modal'
import { SwitchControl } from '../ui/ValueControls'
import { label, options, type Schema } from './schema'
import { type Screen, useLabels } from './runtime'

type Attribute = { key: string; kind: string; title: string; ops: string[]; items: Record<string, string> }
type Draft = { id: string; negated: boolean } & (
  | { kind: 'rule'; attr: Attribute; op: string; values: string[] }
  | { kind: 'group'; op: 'and' | 'or'; args: Draft[] }
  | { kind: 'saved'; original: object }
)
const supported = new Set(['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'contains', 'startsWith', 'notContains', 'oneOf', 'notOneOf', 'isNull'])
const list = (op: string) => op === 'oneOf' || op === 'notOneOf'
const empty = (attr: Attribute) => attr.kind === 'boolean' ? 'false' : ''
const node = () => ({ id: crypto.randomUUID(), negated: false })
const rule = (attr: Attribute): Draft => ({ ...node(), kind: 'rule', attr, op: attr.ops[0], values: [empty(attr)] })
const group = (args: Draft[], op: 'and' | 'or' = 'and'): Draft => ({ ...node(), kind: 'group', op, args })

function attributes(schema: Schema) {
  const result = new Map<string, Attribute>()
  for (const [name, field] of Object.entries(schema.fields)) {
    const title = label(name, field)
    for (const attr of field.attributes) {
      const ops = attr.operators?.filter(op => supported.has(op)) ?? []
      if (ops.length) {
        const items = attr.filterTargets?.map(key => [key, key])
          ?? (field.settings?.allowCustomOptions ? [] : options(field).map(item => [item.key, item.label]))
        result.set(attr.key, { key: attr.key, ops, kind: attr.kind.replace(/\[\]$/, ''), items: Object.fromEntries(items),
          title: title + (field.attributes.length > 1 ? ' · ' + attr.key : '') })
      }
      // Membership uses the relation's logical name, not its storage attribute.
      if (attr.operators?.includes('has')) {
        const targets = field.relation === 'parent' || field.relation === 'parents' ? field.targets ?? [] : ['']
        for (const target of targets) {
          const key = target ? name + ':' + target : name
          result.set(key, { key, kind: 'uuid', title: target ? title + ' · ' + target : title, ops: ['has'], items: {} })
        }
      }
    }
  }
  return result
}

function operand(attr: Attribute, text: string) {
  const { kind, items } = attr
  if (!text || Object.keys(items).length && !Object.hasOwn(items, text)) return
  if (kind === 'integer' || kind === 'duration' || kind === 'decimal') {
    const parsed = checkInput({ type: kind }, text)
    if (parsed.status === 'ok' && (typeof parsed.value === 'number' || typeof parsed.value === 'string')) return parsed.value
    return
  }
  if (kind === 'boolean') return text === 'true'
  if (kind === 'date') return z.iso.date().safeParse(text).data
  if (kind === 'datetime') return z.iso.datetime({ offset: true }).safeParse(text).data
  if (kind === 'uuid') return z.guid().lowercase().safeParse(text).data
  return text
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

function restore(value: object, fields: Map<string, Attribute>): Draft {
  // Only restore editable shapes that round-trip exactly. Paths, formulas and
  // new operand formats survive edits to sibling conditions in saved views.
  const saved: Draft = { ...node(), kind: 'saved', original: value }
  if (!isObject(value)) return saved
  const { op, args, field } = value
  const size = Object.keys(value).length
  if (size === 2 && Array.isArray(args) && args.length && args.every(isObject)) {
    if (op === 'and' || op === 'or') return group(args.map(arg => restore(arg, fields)), op)
    if (op === 'not' && args.length === 1) {
      const child = restore(args[0], fields)
      if (!child.negated) return { ...child, negated: true }
    }
  }
  const attr = typeof field === 'string' && fields.get(field)
  if (!attr || typeof op !== 'string' || !attr.ops.includes(op)) return saved
  if (op === 'isNull' && size === 2) return { ...node(), kind: 'rule', attr, op, values: [empty(attr)] }
  const raw = list(op) ? value.value : [value.value]
  if (size !== 3 || op === 'isNull' || !Array.isArray(raw) || !raw.length ||
    raw.some(item => !['boolean', 'string', 'number'].includes(typeof item) || operand(attr, String(item)) !== item)) return saved
  return { ...node(), kind: 'rule', attr, op, values: raw.map(String) }
}

function encode(draft: Draft): object | undefined {
  let condition: object
  if (draft.kind === 'saved') condition = draft.original
  else if (draft.kind === 'group') {
    const args = draft.args.map(encode)
    if (args.includes(undefined)) return
    condition = { op: draft.op, args }
  } else {
    const { attr, op } = draft
    condition = { field: attr.key, op }
    if (op !== 'isNull') {
      const values = draft.values.map(text => operand(attr, text))
      if (values.includes(undefined)) return
      condition = { ...condition, value: list(op) ? values : values[0] }
    }
  }
  return draft.negated ? { op: 'not', args: [condition] } : condition
}

function fits(value: object) {
  let count = 0
  function visit(expr: object, depth: number): boolean {
    if (++count > 64 || depth > 10) return false
    return !('args' in expr && Array.isArray(expr.args)) || expr.args.every(arg => !isObject(arg) || visit(arg, depth + 1))
  }
  return visit(value, 1) && new TextEncoder().encode(JSON.stringify(value)).length <= 16 * 1024
}

export function Filter({ dark, schema, value, onClose, onApply }: Screen & {
  value?: object; onClose: () => void; onApply: (filter?: object) => void
}) {
  const { t, input, primary, i18n } = useLabels(dark)
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  const labels = useMemo(() => setupI18n({ locale, messages: { en, ru: ru satisfies typeof en } }), [locale])
  const f = (key: keyof typeof en) => labels._(key)
  const fields = useMemo(() => attributes(schema), [schema])
  const first = fields.values().next().value
  const [root, setRoot] = useState(() => value ? restore(value, fields) : first && rule(first))
  const result = root && encode(root)
  const overLimit = result && !fits(result)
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
        {select(t('operator'), Object.fromEntries(draft.attr.ops.map(op => [op, Object.hasOwn(en, op) ? f(op as keyof typeof en) : t(op)])),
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
        <div className="min-h-0 overflow-auto">{root ? render(root, setRoot) : t('noFields')}</div>
        {overLimit && <span role="alert">{f('limit')}</span>}
        <div className="flex flex-wrap gap-2">
          <ButtonControl label={t('apply')} appearance={{ ...primary, size: 'md' }} disabled={!result || overLimit}
            onClick={() => result && onApply(result)} />
          <ButtonControl label={t('clear')} appearance={input} onClick={() => onApply()} />
          <ButtonControl label={t('cancel')} appearance={input} onClick={onClose} />
        </div>
      </div>
    </Modal>
  </FieldSet>
}
