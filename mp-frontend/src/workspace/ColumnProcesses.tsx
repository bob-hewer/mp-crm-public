import { useLingui } from '@lingui/react'
import { IconPlus } from '@tabler/icons-react'
import { useInfiniteQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { CrmField } from '../ui/CrmField'
import { Alert } from '../ui/feedback/Feedback'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import type { ColumnRules } from './ColumnRules'
import { usePipelineLabels } from './pipeline-labels'
import { quiet, useSubject } from './runtime'
import { catalog } from './workflow-model'

export function Multiple({ dark, label, value = [], names, change, limit, placeholder }: {
  dark: boolean; label: string; value?: string[]; names: Record<string, string>; change: (next?: string[]) => void
  limit: number; placeholder?: string
}) {
  const { t } = usePipelineLabels(dark)
  const keys = new Set([...Object.keys(names), ...value])
  return <CrmField dark={dark} standalone widthUnits="full" fieldType="multi_enum" label={label}>
    {control => <MultiChoiceControl {...control} items={[...keys]} itemLabels={names} value={value}
      width="full" placeholder={placeholder} removeLabel={t('remove')} emptyLabel={t('none')}
      onValueChange={items => { if (items.length <= limit) change(items.length ? items : undefined) }} />}
  </CrmField>
}

type Source = { dark: boolean; object: string }
type Options = { names: Record<string, string>; before: Set<string> }

function ProcessList({ dark, object, keys, children }: Source & {
  keys: string[]; children: (options: Options) => ReactNode
}) {
  const { t, action } = usePipelineLabels(dark)
  const { i18n } = useLingui()
  const subject = useSubject()
  const list = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'pipeline-processes', subject], initialPageParam: '',
    queryFn: async ({ pageParam, signal }) =>
      catalog.parse(await request('admin/workflows?limit=200' + (pageParam ? '&cursor=' + pageParam : ''),
        { method: 'GET' }, signal)),
    getNextPageParam: result => result.nextCursor,
  })
  // An unpublished draft may have a different trigger, title and target.
  const eligible = (list.data?.pages ?? []).flatMap(page => page.items
    .filter(item => item.published > 0 && item.pipeline && item.publishedObject === object))
  const names = Object.fromEntries(eligible.map(item =>
    [item.key, item.publishedLabel ? item.publishedLabel + ' · ' + item.key : item.key]))
  const before = new Set(eligible.filter(item => item.beforeSave).map(item => item.key))
  const unavailable = keys.filter(key => !Object.hasOwn(names, key))
  return <>
    {children({ names, before })}
    <ButtonControl label={i18n._('workflows.new')} leading={<IconPlus />} appearance={action} nativeButton={false}
      render={<a href={'/crm/workflows?new=1&pipelineObject=' + encodeURIComponent(object)} target="_blank" rel="noopener" />} />
    {list.isError ? <div className="flex items-center gap-2">
      <Alert dark={dark} tone="warning" title={t('processError')} />
      <ButtonControl appearance={action} label={t('retry')} onClick={() => void list.refetch()} />
    </div> : list.hasNextPage ?
      <ButtonControl label={t('loadProcesses')} appearance={action} disabled={list.isFetching}
        onClick={() => void list.fetchNextPage()} /> :
      !list.isPending && unavailable.length > 0 && <Alert dark={dark} tone="warning" title={t('unavailableProcesses')}
        description={unavailable.join(', ')} />}
  </>
}

type Group = {
  id: 'entryAutomations' | 'exitAutomations' | 'transition'
  before: string
  after: string
  bindings: NonNullable<ColumnRules['entryAutomations']>
  change: (bindings: ColumnRules['entryAutomations']) => void
}

export function Processes({ dark, object, groups }: Source & { groups: Group[] }) {
  const { t } = usePipelineLabels(dark)
  const keys = groups.flatMap(group => group.bindings.map(item => item.key))
  return <>
    <ProcessList dark={dark} object={object} keys={keys}>{({ names, before }) =>
      groups.map(group => <div key={group.id} className="grid gap-3 sm:grid-cols-2">
        {(['before', 'after'] as const).map(phase => {
          const other = group.bindings.filter(item => item.phase !== phase)
          const choices = Object.fromEntries(Object.entries(names).filter(([key]) =>
            (phase === 'after' || before.has(key)) && !other.some(item => item.key === key)))
          return <Multiple key={phase} dark={dark} label={group[phase]} names={choices} limit={30 - other.length}
            value={group.bindings.filter(item => item.phase === phase).map(item => item.key)}
            change={items => {
              const selected = (items ?? []).map(key => ({ key, phase }))
              const next = phase === 'before' ? [...selected, ...other] : [...other, ...selected]
              group.change(next.length ? next : undefined)
            }} />
        })}
      </div>)}
    </ProcessList>
    <p className="text-sm text-muted">{t('columnHookHint')}</p>
  </>
}

export function ColumnProcesses({ dark, object, value, change, entry, exit }: Source & {
  entry: boolean; exit: boolean; value: ColumnRules; change: (value: ColumnRules) => void
}) {
  const { t } = usePipelineLabels(dark)
  const sides = (['entryAutomations', 'exitAutomations'] as const).filter(key => key === 'entryAutomations' ? entry : exit)
  return <Processes dark={dark} object={object} groups={sides.map(side => ({
    id: side,
    before: t(side === 'entryAutomations' ? 'entryBefore' : 'exitBefore'),
    after: t(side === 'entryAutomations' ? 'entryAfter' : 'exitAfter'),
    bindings: value[side] ?? [],
    change: items => change({ ...value, [side]: items }),
  }))} />
}
