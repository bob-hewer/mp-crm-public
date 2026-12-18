import { skipToken, useInfiniteQuery } from '@tanstack/react-query'
import { IconFilter, IconSearch } from '@tabler/icons-react'
import { useEffect, useState } from 'react'
import { ButtonControl } from '../ui/ActionControls'
import type { RelationValue } from '../ui/RelationControl'
import { dataset, details, type Criteria } from './board-model'
import { useDatasetPages } from './DatasetSubscriptions'
import { Filter, FilterTags } from './Filter'
import { conjunction } from './filter-model'
import { SearchDialog } from './RecordListDialogs'
import { quiet, type Screen, useLabels } from './runtime'
import { useCardDisplay } from './useCardRelations'
import type { RelationTable } from './schema'
import type { Membership } from './presentation'

type Choice = Criteria & { sort?: RelationTable['sort'] }
type Options = Omit<Screen, 'schema'> & {
  schema?: Screen['schema']
  table?: RelationTable
  membersOf?: Membership
  members: readonly RelationValue[]
  end?: number
  expanded: boolean
  showTable: boolean
}

// The card owns the full membership for updates. A presentation query selects
// only its readable rows and determines their order without rewriting the links.
export function useRelationSelection({ schema, dark, csrfToken, table, membersOf, members, end, expanded, showTable }: Options) {
  const { t, action } = useLabels(dark)
  const [dialog, open] = useState<'search' | 'filter'>()
  const [state, set] = useState<{ object: string; choice: Choice }>()
  const screen = membersOf && schema && { schema, dark, csrfToken }
  const choice = state && state.object === schema?.object ? state.choice : {}
  const change = (patch: Partial<Choice>) => {
    if (schema) set({ object: schema.object, choice: { ...choice, ...patch } })
    open(undefined)
  }
  const extra = expanded ? choice.filter : undefined
  const filter = table?.filter && extra ? conjunction([table.filter, extra]) : table?.filter ?? extra
  const criteria = { filter, search: expanded ? choice.search : undefined }
  const order = choice.sort ?? table?.sort
  const sorted = !!order?.length
  const enabled = showTable && !!screen && !!(sorted || filter || criteria.search)
  const body = { kind: 'records', membersOf, query: { ...criteria, sort: sorted ? order : undefined, fields: [],
    limit: 200, includeAvatar: false } }
  const result = useInfiniteQuery({
    ...quiet,
    queryKey: ['crm', 'analytics', schema?.object, schema?.revision, body],
    initialPageParam: '',
    queryFn: !screen || !enabled ? skipToken : ({ signal, pageParam }) => dataset(screen, details,
      { ...body, query: { ...body.query, cursor: pageParam || undefined, includeTotal: !pageParam } }, signal),
    getNextPageParam: last => last.records.nextCursor || undefined,
  })
  const index = new Map(members.flatMap(member => member.canOpen && member.id ? [[member.id, member] as const] : []))
  const { error, reload } = useDatasetPages(result, csrfToken,
    membersOf && schema ? { source: membersOf.object, target: schema.object } : undefined)
  const failed = !!error
  // Keep the order and total across an unrelated card edit. A different
  // membership, grant, filter, sort or object must start with its own result.
  const memberScope = showTable && membersOf && schema ? [
    schema.object, schema.revision, membersOf.object, membersOf.id, membersOf.field,
    criteria, order, members.map(member => member.canOpen ? member.id : null),
  ] : undefined
  const pages = useCardDisplay(enabled ? memberScope : undefined, failed ? undefined : result.data?.pages,
    enabled && !failed && result.isPending)
  const rows = enabled ? pages?.flatMap(page =>
    page.records.items.flatMap(row => index.get(row.id) ?? [])) ?? [] : members
  const { fetchNextPage, hasNextPage, isFetching } = result
  useEffect(() => {
    if (enabled && hasNextPage && !isFetching && !failed && rows.length <= (end ?? 0)) void fetchNextPage()
  }, [enabled, rows.length, end, hasNextPage, isFetching, failed, fetchNextPage])
  const sortable = new Map(Object.entries(schema?.fields ?? {}).flatMap(([name, field]) => {
    const key = field.attributes.find(attr => attr.sortable)?.key
    return key ? [[name, key] as const] : []
  }))
  const sort = (order ?? []).flatMap(term => {
    const name = [...sortable].find(([, key]) => key === term.field)?.[0]
    return name ? [{ field: name, desc: !!term.desc }] : []
  })
  const commands = screen && expanded && <>
    <ButtonControl appearance={action} iconOnly leading={<IconSearch />} label={t('search')} onClick={() => open('search')} />
    <ButtonControl appearance={action} iconOnly leading={<IconFilter />} label={t(extra ? 'filterActive' : 'filter')}
      onClick={() => open('filter')} />
  </>
  const controls = screen && expanded && <>
    <FilterTags {...screen} favorites={[]} active={[]} value={extra} search={choice.search}
      edit={() => open('filter')} change={change} />
    {dialog === 'search' && <SearchDialog dark={dark} value={choice.search} close={() => open(undefined)}
      apply={search => change({ search })} />}
    {dialog === 'filter' && <Filter {...screen} value={extra} baseFilter={table?.filter} onClose={() => open(undefined)}
      onApply={filter => change({ filter })} />}
  </>
  return {
    rows, commands, controls, criteria, order, sort, sortable, memberScope,
    count: enabled ? pages?.[0]?.records.total ?? rows.length : rows.length,
    failed: enabled && failed, retry: reload, pending: enabled && result.isPending && !pages,
    orderBy: (next: typeof sort) => change({ sort: next.flatMap(({ field, desc }) => {
      const key = sortable.get(field)
      return key ? [{ field: key, desc }] : []
    }) }),
  }
}
