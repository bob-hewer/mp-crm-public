import { createPortal } from 'react-dom'
import { setupI18n } from '@lingui/core'
import { useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { IconFilter, IconPlus, IconSearch, IconTrash, IconX } from '@tabler/icons-react'
import en from '../../resources/i18n/en/filter.json'
import ru from '../../resources/i18n/ru/filter.json'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { SelectControl } from '../ui/ChoiceControls'
import { CalendarAction } from '../ui/CalendarControl'
import { calendarFormats } from '../ui/calendar-values'
import { CrmField } from '../ui/CrmField'
import { ExpressionField } from '../ui/ExpressionField'
import { Alert } from '../ui/feedback/Feedback'
import type { ExpressionItem } from '../ui/expression'
import { Tag } from '../ui/Tag'
import { defaultAppearance } from '../ui/control-appearance'
import { ControlDisabledContext } from '../ui/ControlGroup'
import { FieldSet } from '../ui/field-presentation'
import { Modal } from '../ui/Modal'
import {
  allowFx, combineFilter, compatible, conjunction, contextChoices, empty, encode, fits, group, hasFormula, hasOpaque,
  list, literalType, matchesRelatedTask, operand, parseFilterTime, resolveTags, restore, rule, terms, unary, type Attribute, type ContextValue, type Draft, type Preset, type TaskMatch,
} from './filter-model'
import { useSavedViews, smartPresets } from './saved-views'
import { fieldMenu, useFilterFields } from './filter-fields'
import type { Schema } from './schema'
import { useExpressionCatalog } from './expression-catalog'
import { localDateTime } from './field-display'
import { useInputLabels } from './input-labels'
import { useTargetRecords } from './WorkflowTargets'
import { PreferencesContext } from './preferences'
import { type Screen, useLabels } from './runtime'

function useFilterLabels(dark: boolean) {
  const ui = useLabels(dark)
  const locale: 'ru' | 'en' = ui.i18n.locale === 'ru' ? 'ru' : 'en'
  const labels = useMemo(() => setupI18n({ locale, messages: { en, ru: ru satisfies typeof en } }), [locale])
  const f = (key: keyof typeof en) => labels._(key)
  function operator(name: string, kind: string): string {
    if (kind === 'date' || kind === 'datetime') {
      if (name === 'lt') return f('before')
      if (name === 'lte') return f('beforeOrEqual')
      if (name === 'gt') return f('after')
      if (name === 'gte') return f('afterOrEqual')
    }
    if (name === 'has') return ui.t('contains')
    if (name === 'notHas') return ui.t('notContains')
    if (name.startsWith('not:')) return f('not') + ' (' + operator(name.slice(4), kind) + ')'
    return Object.hasOwn(en, name) ? f(name as keyof typeof en) : ui.t(name)
  }
  function contextLabel(value: ContextValue) {
    const zone = value.context === 'actor' || value.context === 'now' ? undefined : value.timeZone ?? 'UTC'
    return [f(value.context), zone].filter(Boolean).join(' · ')
  }
  return { ...ui, f, locale, operator, contextLabel } as const
}

function filterTag(dark: boolean) {
  return { dark, border: defaultAppearance.border, variant: 'soft', tone: 'accent' } as const
}

function AppliedTags({ dark, active, change }: { dark: boolean; active: Preset[]; change: (next: Preset[]) => void }) {
  return active.map(preset => <Tag key={preset.id} shape="pill" label={preset.name} pressed appearance={filterTag(dark)}
    onClick={() => change(active.filter(item => item.id !== preset.id))} />)
}

type Changes = { filter?: object; search?: string; quick?: Preset[] }

export function FilterTags({ dark, schema, taskRelations, sourceSchema, toolbar, value, favorites, active, search, change, edit, baseFilter, editBase }: Pick<Screen, 'dark' | 'schema'> & {
  taskRelations?: boolean; sourceSchema?: Schema; baseFilter?: object; editBase?: () => void; toolbar?: boolean
  value?: object; favorites: Preset[]; active: Preset[]; search?: string
  change: (patch: Changes) => void; edit: () => void
}) {
  const { t, f, operator, locale, contextLabel } = useFilterLabels(dark)
  const { timeZone } = useContext(PreferencesContext)
  const { fields } = useFilterFields(schema, sourceSchema, f('source'), locale, false, value)
  const manual = terms(value).map(term => restore(term, fields, taskRelations))
  const visibleFavorites = favorites.filter(item => item.filter !== baseFilter && item.filter !== value)
  const choices = new Map([...visibleFavorites, ...active].map(item => [item.id, item]))
  const opaque = manual.some(hasOpaque)
  if (!baseFilter && !choices.size && !manual.length && !search) return null
  const shape = toolbar ? 'badge' : 'pill'
  const appearance = filterTag(dark)
  function caption(draft: Draft): string {
    if (draft.kind === 'saved') return f('saved')
    if (draft.kind === 'group') return [draft.taskMatch && f(draft.taskMatch), f(draft.op), draft.args.length].filter(Boolean).join(' · ')
    const { attr, op } = draft
    const values = unary(op) ? [] : draft.rightFx ? [draft.rightExpression] :
      draft.context ? [contextLabel(draft.context)] : draft.rightField ? [draft.rightField.title] :
      draft.values.map(value => Object.hasOwn(attr.items, value) ? attr.items[value] :
        attr.kind === 'boolean' ? f(value === 'true' ? 'yes' : 'no') :
        attr.kind === 'date' ? calendarFormats[locale].display(value) :
        attr.kind === 'datetime' ? calendarFormats[locale].display(localDateTime(value, timeZone)) : value)
    return [draft.leftFx ? draft.leftExpression : attr.title, operator(op, attr.kind), values.join(', ')].filter(Boolean).join(' · ')
  }
  return <div role="group" aria-label={f('quickFilters')}
    className={'flex max-h-32 max-w-full flex-wrap items-center gap-1 overflow-y-auto ' + (toolbar ? '' : 'shrink-0 shell-inset-x py-1')}>
    {baseFilter && <Tag shape="pill" label={t('viewFilter')} leading={<IconFilter />} appearance={appearance} onClick={editBase} />}
    {Array.from(choices.values(), item => {
      const selected = active.some(preset => preset.id === item.id)
      const off = () => change({ quick: active.filter(preset => preset.id !== item.id) })
      const quick = [...active, item]
      const combined = combineFilter(value, quick, baseFilter)
      return <Tag key={item.id} shape={shape} label={item.name} pressed={selected}
        appearance={selected ? appearance : { ...appearance, tone: 'content' }}
        disabled={!selected && (!!combined && !fits(combined) || opaque)}
        onClick={selected ? off : () => change({ quick })} />
    })}
    {search && <Tag shape="pill" label={search} appearance={appearance} leading={<IconSearch />}
      trailingAction={{ label: t('clearSearch'), icon: <IconX />, onClick: () => change({ search: undefined }) }} />}
    {manual.map((draft, index) => {
      const title = caption(draft)
      return <Tag key={index} shape={shape} label={title} appearance={appearance} onClick={edit}
        trailingAction={{ label: t('remove') + ' · ' + title, icon: <IconX />,
          onClick: () => change({ filter: conjunction(terms(value).filter((_, i) => i !== index)) }) }} />
    })}
  </div>
}

type FilterProps = Screen & {
  taskColumn?: { listId?: string }
  title?: string; value?: object; sourceSchema?: Schema; deterministic?: boolean; baseFilter?: object
  onClose: () => void; onApply: (filter?: object, quick?: Preset[]) => void
}

type PanelProps = FilterProps & {
  footer?: HTMLElement | null; active?: Preset[]; readOnly?: boolean
  initialDraft?: ReturnType<typeof group>; onEdit?: (draft: ReturnType<typeof group>, ready?: object) => void
  tools?: (filter?: object) => ReactNode
  actions?: (filter?: object) => ReactNode
}

// Outside record views a preset supplies a snapshot of the condition tree.
// Editing it or clearing the local filter cannot modify the saved definition.
export function Filter(props: FilterProps & { presets?: Preset[] }) {
  const { dark, schema, deterministic, onClose } = props
  const { t, f, input, action, locale, problem } = useFilterLabels(dark)
  const [opened, open] = useState(false)
  const views = useSavedViews(schema.object, opened && !props.presets)
  const presets = props.presets ?? smartPresets(schema, views.data?.items ?? [], !!deterministic)
  const empty = deterministic && views.data?.items.some(item => item.smartFilter) ? f('noRollupPresets') : t('noSmartFilters')
  const [selected, select] = useState<Preset>()
  const title = props.title ?? t('filter')
  return <FieldSet usage="admin" locale={locale}>
    <Modal open onClose={onClose} title={title}>
      <div className="flex max-h-[90dvh] w-[min(920px,94vw)] max-w-full flex-col gap-3 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">{title}</h2>
          <div className="ms-auto w-[min(320px,calc(100%-40px))]">
            <SelectControl label={t('smartFilters')} appearance={input} value={selected?.id ?? null}
              placeholder={t('smartFilters')} items={presets.map(item => item.id)}
              itemLabels={Object.fromEntries(presets.map(item => [item.id, item.name]))}
              emptyLabel={views.isFetching ? t('loading') : views.error ? problem(views.error) : empty}
              onOpenChange={next => { if (next) open(true) }}
              onValueChange={key => select(presets.find(item => item.id === key))} />
          </div>
          <ButtonControl label={t('close')} appearance={{ ...action, variant: 'ghost' }} iconOnly leading={<IconX />} onClick={onClose} />
        </div>
        <FilterPanel key={selected?.id ?? ''} {...props} value={selected?.filter ?? props.value} />
      </div>
    </Modal>
  </FieldSet>
}

export function FilterPanel(props: PanelProps) {
  const { dark, schema, sourceSchema, deterministic, value } = props
  const { t, f, locale } = useFilterLabels(dark)
  const catalog = useFilterFields(schema, sourceSchema, f('source'), locale, !!deterministic, value)
  return catalog.loadingSaved ? <div role="status">{t('loading')}</div> : <FilterEditor {...props} catalog={catalog} />
}

type TargetChoices = { items: Record<string, string>; search: (text: string) => void; empty: string }

function TargetOptions({ object, csrfToken, dark, value, expression, filter, children }: Pick<Screen, 'dark' | 'csrfToken'> & {
  object: string; value: string; expression?: string; filter?: object; children: (choices: TargetChoices) => ReactNode
}) {
  const id = expression?.match(/^\{\$value\.([a-f0-9-]{36})\}$/i)?.[1]
  const ids = [...new Set([value, id ?? ''].filter(Boolean))]
  const { current, records, empty, search } = useTargetRecords({ dark, csrfToken, object, ids, filter })
  const fx = expression !== undefined
  useEffect(() => { if (fx) search('') }, [fx, search])
  const items = Object.fromEntries([...current, ...records].map(row => [row.id, row.label]))
  return children({ items, search, empty })
}

function FilterEditor({ dark, csrfToken, taskColumn, value, active = [], onApply, baseFilter, deterministic, actions, readOnly,
  initialDraft, onEdit, tools, footer, catalog: fieldCatalog }: PanelProps & { catalog: ReturnType<typeof useFilterFields> }) {
  const { fields, failure } = fieldCatalog
  const { t, primary, f, locale, operator, contextLabel, problem } = useFilterLabels(dark)
  const first = [...fields.values()].find(attr => !attr.source)
  const [root, setRoot] = useState(() => {
    if (initialDraft) return initialDraft
    const initial = value ? restore(value, fields, !!taskColumn) : !active.length && first ? rule(first) : undefined
    return initial?.kind === 'group' ? initial : group(initial ? [initial] : [])
  })
  const [excluded, exclude] = useState<string[]>([])
  const quick = active.filter(item => !excluded.includes(item.id))
  // The editor always has one group at its root. A standalone predicate
  // keeps its compact wire format until a connective is needed.
  function prepare(draft: typeof root) {
    const standalone = !draft.taskMatch && draft.op === 'and' && draft.args.length === 1 && draft.args[0].kind !== 'group' &&
      !(value && 'op' in value && value.op === 'and')
    const result = encode(standalone ? draft.args[0] : draft)
    const incomplete = !!draft.args.length && !result
    const query = combineFilter(result, quick, baseFilter)
    const overLimit = query && !fits(query)
    const ready = !overLimit && !incomplete ? combineFilter(result, quick) : undefined
    return { result, overLimit, ready }
  }
  const { result, overLimit, ready } = prepare(root)
  function editRoot(next: typeof root) {
    onEdit?.(next, prepare(next).ready)
    setRoot(next)
  }
  const { t: fieldText } = useInputLabels(locale)
  const { timeZone } = useContext(PreferencesContext)
  const catalog = useExpressionCatalog(hasFormula(root), 'sql')
  const menu = { loading: t('loading'), empty: f('noMatches'), related: f('related') }
  const entry = (attr: Pick<Attribute, 'key' | 'title'>): ExpressionItem => ({
    key: attr.key, label: attr.title, qualifiedLabel: attr.title, kind: 'field', palette: 'sky',
  })
  const references = fieldMenu(fieldCatalog, attr => !attr.source, { ...menu, left: true, lists: true })
  const expression = (attr: Attribute) => !attr.ops.includes('has') && attr.kind !== 'objectType'
  const expressions = fieldMenu(fieldCatalog, attr => !attr.source && expression(attr), { ...menu, left: true, lists: true })
  const label = (caption: string, fx?: boolean, dynamic?: boolean) => ({
    clearLabel: fieldText('clear') + ' · ' + caption, fxLabel: fieldText('formulaMode'),
    insertLabel: dynamic && !fx ? f('insertValue') : fieldText(fx ? 'insertFormula' : 'insertField'),
  })
  function select(title: string, items: Record<string, string>, selected: string, change: (key: string) => void, compact = false) {
    return <CrmField widthUnits="full" standalone dark={dark} fieldType="enum" label={title}>
      {control => <SelectControl {...control} items={Object.keys(items)} itemLabels={items} value={selected || null}
        appearance={compact ? { ...control.appearance, fontSize: 'xs' } : control.appearance}
        emptyLabel={f('select')} onValueChange={next => next && change(next)} />}
    </CrmField>
  }
  const taskMatches: TaskMatch[] = []
  if (taskColumn && fields.get('parentTask')?.target === 'Task') taskMatches.push('parentTask', 'noParent')
  if (taskColumn && fields.get('subtasks')?.target === 'Task') taskMatches.push('subtasks', 'noSubtasks')
  function render(draft: Draft, update: (next: Draft) => void, depth = 1, remove?: () => void,
    related = false, board?: string): ReactNode {
    // Only siblings in a conjunction constrain each other. A board from an
    // alternative branch or the current task must never scope a subtask.
    if (taskColumn && draft.kind === 'group') {
      if (draft.taskMatch) board = undefined
      if (draft.op === 'and') {
        const selected = draft.args.find(arg => arg.kind === 'rule' && !arg.unselected && arg.attr.key === 'board' && arg.op === 'has')
        if (selected?.kind === 'rule') board = resolveTags(selected)?.values[0] || board
      }
    }
    function add(child: Draft) {
      if (draft.kind === 'group') update({ ...draft, args: [...draft.args, child] })
    }
    const right = draft.kind === 'rule' && !draft.attr.ops.includes('has') && !unary(draft.op) ?
      fieldMenu(fieldCatalog, attr => draft.rightFx ? expression(attr) && compatible({ ...draft, leftFx: true }, attr) :
        compatible(draft, attr), { ...menu, lists: list(draft.op) }) : []
    const dynamic = new Map<string, ContextValue>()
    if (draft.kind === 'rule' && !deterministic) {
      for (const item of contextChoices(draft)) {
        dynamic.set('$context.' + item.context, draft.context?.context === item.context ? draft.context : item)
      }
    }
    if (draft.kind === 'rule' && !draft.rightFx) right.unshift(...Array.from(dynamic, ([key, item]) => entry({ key, title: contextLabel(item) })))
    const selected = draft.kind === 'rule' ? draft.rightField : undefined
    if (selected?.linked && !fields.has(selected.key)) right.unshift(entry(selected))
    const selection = draft.kind === 'rule' && draft.context ? '$context.' + draft.context.context : selected?.key
    const fx = !deterministic && draft.kind === 'rule' && allowFx(draft.attr, draft.op)
    const result = draft.kind === 'rule' && draft.attr.kind === 'integer' ? 'decimal' : draft.kind === 'rule' ? draft.attr.kind : ''
    const formulas = catalog.formulas(fieldText('formula'), result)
    const removeAction = !readOnly && remove && <ButtonControl label={f(draft.kind === 'group' ? 'removeGroup' : 'remove')} iconOnly
      appearance={{ ...dialogSecondary(dark), tone: 'danger' }} leading={<IconTrash />} onClick={remove} />
    const left = draft.kind === 'rule' && draft.leftFx ? expressions :
      draft.kind === 'rule' && draft.attr.linked && !fields.has(draft.attr.key) ? [entry(draft.attr), ...references] : references
    return <div key={draft.id} role={draft.kind === 'group' ? 'group' : undefined}
      aria-label={draft.kind === 'group' ? f(draft.op) : undefined}
      className={draft.kind === 'group' ?
        'grid min-w-0 gap-2 rounded border border-divider bg-elevated/50 p-2' : 'grid min-w-0 gap-2'}>
      {draft.kind === 'group' && <div className="flex flex-wrap items-end gap-2">
        {!!taskMatches.length && !related && !draft.args.some(matchesRelatedTask) && <div className="w-64 max-w-full">
          {select(f('checkTask'), { current: f('currentTask'), ...Object.fromEntries(taskMatches.map(key => [key, f(key)])) },
            draft.taskMatch ?? 'current', key => update({ ...draft, taskMatch: taskMatches.find(item => item === key) }))}
        </div>}
        <div className="w-24 max-w-full">
          {select(f('match'), { and: f('and'), or: f('or') }, draft.op,
            op => update({ ...draft, op: op === 'or' ? 'or' : 'and' }))}
        </div>
        {first && !readOnly && <ButtonControl label={f('add')} leading={<IconPlus />} appearance={dialogSecondary(dark)}
          disabled={depth >= 10} onClick={() => add(rule(first))} />}
        {first && !readOnly && <ButtonControl label={f('group')} leading={<IconPlus />} appearance={dialogSecondary(dark)}
          disabled={depth >= 9} onClick={() => add(group([rule(first)], draft.op === 'or' ? 'and' : 'or'))} />}
        {removeAction}
      </div>}
      {draft.kind === 'saved' && <div className="flex justify-between gap-2">
        {taskColumn ? <span>{f('saved')}</span> : <details className="min-w-0"><summary>{f('saved')}</summary>
          <code className="break-all">{JSON.stringify(draft.original)}</code></details>}{removeAction}</div>}
      {draft.kind === 'group' && draft.args.map((child, i) => render(child,
        next => update({ ...draft, args: draft.args.map((arg, j) => i === j ? next : arg) }), depth + 1,
        draft.args.length > 1 ? () => update({ ...draft, args: draft.args.filter((_, j) => i !== j) }) :
          child.kind === 'group' && first ? () => update({ ...draft, args: [rule(first)] }) : undefined,
        related || !!draft.taskMatch, board))}
      {draft.kind === 'rule' && <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-2
        max-sm:[&>*:nth-child(2)]:col-span-full max-sm:[&>*:nth-child(3)]:col-span-full sm:grid-cols-[minmax(0,320px)_160px_minmax(0,320px)_auto]">
        <ExpressionField fieldType="dynamicFilter" widthUnits="full" dark={dark} label={t('field')} {...label(t('field'), draft.leftFx)}
          fields={left} formulas={formulas}
          value={draft.leftFx ? draft.leftExpression ?? '' : draft.unselected ? '' : '{' + draft.attr.key + '}'}
          filter={{ fx: !!draft.leftFx, allowFx: fx && !draft.context, emptyLabel: fieldText('empty'),
            onFxChange: leftFx => {
              const next = { ...draft, leftFx }
              if (next.rightField && !compatible(next, next.rightField)) next.rightField = undefined
              update(next)
            } }}
          onValueChange={text => {
            if (draft.leftFx) return update({ ...draft, leftExpression: text })
            const key = text.slice(1, -1)
            const attr = key === draft.attr.key ? draft.attr : fields.get(key)
            if (!attr || attr.key === draft.attr.key) update({ ...draft, unselected: !attr })
            else update({ ...rule(attr), id: draft.id })
          }} />
        {select(t('operator'), Object.fromEntries(draft.attr.ops
          .filter(op => !draft.leftFx || allowFx(draft.attr, op)).map(op => [op, operator(op, draft.attr.kind)])),
          draft.op, op => {
            const next = { ...draft, op, tagInputs: undefined, values: list(op) ? draft.values : draft.values.slice(0, 1) }
            if (!allowFx(draft.attr, op)) next.rightFx = false
            if (next.rightField && !compatible(next, next.rightField)) next.rightField = undefined
            if (next.context && !contextChoices(next).some(item => item.context === next.context?.context)) next.context = undefined
            update(next)
          }, true)}
        {unary(draft.op) ? <div /> : <div className="grid min-w-0 gap-2">
          {draft.values.map((text, i) => {
            if (i && (selection || draft.tagInputs?.[0]?.field)) return null
            const { kind, target } = draft.attr
            const tag = draft.tagInputs?.[i]
            const editing = !!(draft.rightFx || tag?.fx)
            const formula = fx && editing
            const calendar = kind === 'date' || kind === 'datetime' ? calendarFormats[locale] : undefined
            const local = kind === 'datetime' && operand(draft.attr, text) ? localDateTime(text, timeZone) : text
            const change = (next: string) => update({ ...draft, context: undefined, rightField: undefined,
              values: draft.values.map((v, j) => j === i ? next : v) })
            const setTag = (active: boolean, source = tag?.text ?? '') => {
              const tagInputs = draft.tagInputs?.slice() ?? []
              const key = source.trim().slice(1, -1)
              const field = fields.get(key)
              tagInputs[i] = { fx: active, text: source, context: dynamic.get(key),
                field: active && !i && field && compatible(draft, field) ? field : undefined }
              update({ ...draft, tagInputs })
            }
            const control = (targets?: TargetChoices) => {
              const items = targets?.items ?? (kind === 'boolean' ? { true: f('yes'), false: f('no') } : draft.attr.items)
              const restricted = !!targets || !!Object.keys(items).length
              const choices = formula ? [] : Object.entries(items).map(([key, title]) => entry({ key: '$value.' + key, title }))
              const key = selection ?? (restricted && text ? '$value.' + text : undefined)
              return <ExpressionField fieldType="dynamicFilter" widthUnits="full" dark={dark} label={t('value')}
                {...label(t('value'), editing, dynamic.size > 0)}
                fields={i ? choices : [...choices, ...right]} formulas={fx ? formulas : { ...formulas, kind: 'group', items: [] }}
                value={formula ? draft.rightExpression ?? '' : editing ? tag?.text ?? '' : key ? '{' + key + '}' : ''}
                filter={{ fx: editing, emptyLabel: targets?.empty ?? fieldText('empty'),
                  input: restricted ? { onSearch: targets?.search } : {
                    text: calendar?.display(local) ?? text,
                    onTextChange: next => {
                      const raw = calendar?.read(next) ?? next
                      change(kind === 'datetime' ? parseFilterTime(raw, timeZone) : raw)
                    },
                    action: kind === 'date' || kind === 'datetime' ? (props, input) =>
                      <CalendarAction {...props} input={input} kind={kind} locale={locale} t={fieldText} value={local}
                        onValueChange={next => change(kind === 'datetime' ? parseFilterTime(next, timeZone) : next)} /> : undefined,
                  },
                  onFxChange: active => fx ? update({ ...draft, rightFx: active }) : setTag(active) }}
                onValueChange={value => {
                  if (formula) return update({ ...draft, rightExpression: value })
                  if (editing) return setTag(true, value)
                  const key = value.slice(1, -1)
                  if (key.startsWith('$value.')) return change(key.slice('$value.'.length))
                  if (!key && !selection) return change('')
                  update({ ...draft, context: dynamic.get(key), rightField: key === selected?.key ? selected : fields.get(key) })
                }} />
            }
            return <div key={i} className="grid min-w-0 gap-1">
              {target ? <TargetOptions key={draft.attr.key} dark={dark} csrfToken={csrfToken} object={target}
                filter={taskColumn?.listId && draft.attr.key === 'board' ? { field: 'list', op: 'has', value: taskColumn.listId } :
                  board && draft.attr.key === 'stage' ? { field: 'board', op: 'has', value: board } : undefined}
                value={text} expression={tag?.fx ? tag.text : undefined}>{control}</TargetOptions> : control()}
              {!draft.rightField && draft.values.length > 1 && <ButtonControl label={f('remove')} appearance={dialogSecondary(dark)}
                onClick={() => update({ ...draft, values: draft.values.filter((_, j) => i !== j),
                  tagInputs: draft.tagInputs?.filter((_, j) => i !== j) })} />}
            </div>
          })}
          {!draft.rightFx && (!resolveTags(draft) || !selection && draft.values.some((text, i) =>
            !draft.tagInputs?.[i]?.fx && text && operand(literalType(draft), text) === undefined))
            && <Alert tone="error" dark={dark} title={f('invalid')} />}
          {list(draft.op) && !draft.rightField && !draft.tagInputs?.[0]?.field && <ButtonControl label={f('addValue')} appearance={dialogSecondary(dark)} disabled={draft.values.length >= 2048}
            onClick={() => update({ ...draft, values: [...draft.values, empty(draft.attr)] })} />}
        </div>}
        {removeAction && <div className="col-start-2 row-start-1 self-end sm:col-start-4">{removeAction}</div>}
      </div>}
    </div>
  }
  const buttons = <div className="flex flex-wrap items-center justify-end gap-2">
    {actions ? actions(ready) : <>
      <ButtonControl label={t('clear')} appearance={dialogSecondary(dark)} onClick={() => onApply()} />
      <ButtonControl label={t('apply')} appearance={{ ...primary, size: 'md' }} disabled={!ready}
        onClick={() => quick.length ? onApply(result, quick) : onApply(result)} />
    </>}
  </div>
  return <>
    {tools?.(ready)}
    <div className="grid min-h-0 gap-3 overflow-auto">
      {failure && <div className="flex items-center gap-2">
        <Alert tone="warning" dark={dark} title={problem(failure.error)} />
        <ButtonControl label={t('reload')} appearance={dialogSecondary(dark)} onClick={() => void failure.refetch()} />
      </div>}
      {!!quick.length && <div className="flex flex-wrap gap-1">
        <AppliedTags dark={dark} active={quick} change={next => exclude(active.filter(item => !next.includes(item)).map(item => item.id))} />
      </div>}
      {hasFormula(root) && !!catalog.error && <Alert tone="error" dark={dark} title={t('error')} />}
      <ControlDisabledContext.Provider value={!!readOnly}>
        {render(root, next => {
          if (next.kind === 'group') editRoot(next)
        })}
      </ControlDisabledContext.Provider>
      {!first && !root.args.length && t('noFields')}
    </div>
    {overLimit && <Alert tone="error" dark={dark} title={f('limit')} />}
    {footer ? createPortal(buttons, footer) : buttons}
  </>
}
