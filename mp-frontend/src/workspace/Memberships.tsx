import { Tabs } from '@base-ui/react/tabs'
import { useInfiniteQuery, useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { z } from 'zod'
import { getRecord, queryRecords, request } from '../records'
import { readRelationMembers } from '../relations'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { Modal } from '../ui/Modal'
import { RecordList } from '../ui/records/RecordList'
import { ViewTab, ViewTabList } from '../ui/ViewTabs'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { TextEntry } from './BuilderFields'
import { catalog, recordSchema } from './schema'
import { quiet, type Screen, useCapabilities, useLabels, useSubject } from './runtime'

type Identity = 'User' | 'Role' | 'Group'
type Props = Pick<Screen, 'dark' | 'csrfToken'> & { id: string; close: () => void; owner?: Identity; readOnly?: boolean }
type Binding = {
  id: string; field: 'users' | 'roles'; target: Identity; search: string; canChange: boolean
}
type Change = { source: string; version: number; target: string; remove: boolean }
const choices: Record<Identity, Identity[]> = {
  User: ['Role', 'Group'], Role: ['User', 'Group'], Group: ['User', 'Role'],
}

export function useIntegrationLabels(dark: boolean) {
  const ui = useLabels(dark)
  return {
    ...ui, text: (name: string) => ui.i18n._('integrations.' + name),
    action: { ...ui.action, size: 'md' } as const, primary: { ...ui.primary, size: 'md' } as const,
  }
}

export function useIntegrationCatalog() {
  const subject = useSubject()
  return useQuery({
    ...quiet, queryKey: ['crm', 'catalog', subject], refetchOnMount: false,
    queryFn: async ({ signal }) => catalog.parse(await request('records', { method: 'GET' }, signal)),
  })
}

export function Memberships(props: Props) {
  const { dark, close, owner = 'User', id } = props
  const { text, t, i18n, problem } = useIntegrationLabels(dark)
  const title = owner === 'User' ? text('memberships') : i18n._('identity.' + owner)
  const [picked, select] = useState<string>(choices[owner][0])
  const busy = useIsMutating({ mutationKey: ['membership', id] }) > 0
  const result = useIntegrationCatalog()
  const objects = choices[owner].filter(name =>
    result.data?.items.some(item => item.object === name && item.actions.includes('read')))
  const object = objects.find(name => name === picked) ?? objects[0]
  // Writes always use the physical endpoint. User.roles, User.groups and
  // Role.groups describe inverse membership, never a separate assignment.
  const inverse = owner === 'User' || owner === 'Role' && object === 'Group'
  const source = inverse ? object : owner
  const candidate = inverse ? owner : object
  const field = candidate === 'User' ? 'users' : 'roles'
  return <Modal title={title} open onClose={() => { if (!busy) close() }}>
    <FieldSet usage="admin" locale={i18n.locale}>
      <div className="grid w-[30rem] max-w-full grid-cols-1 gap-3 p-3">
        <h2 className="font-semibold">{title}</h2>
        {result.isError ? <Alert tone="error" dark={dark} title={problem(result.error)} /> :
          result.isPending ? <ShellLoading>{t('loading')}</ShellLoading> : !object ? <Alert tone="warning" dark={dark} title={t('denied')} /> :
            <Tabs.Root value={object} onValueChange={value => { if (!busy) select(value) }}
              className="@container grid min-w-0 grid-cols-1 gap-3">
              <ViewTabList label={title} variant="pill" dark={dark}>
                {objects.map(name => <ViewTab key={name} value={name}
                  name={name === 'User' ? i18n._('identity.members') : text(name)} active={object === name} />)}
              </ViewTabList>
              {!props.readOnly && <p className="text-sm text-muted">{text('assignHint')}</p>}
              {objects.map(name => <Tabs.Panel value={name} key={name}>
                {name === object && <Assignments {...props} object={source} inverse={inverse} field={field} target={candidate}
                  editable={!props.readOnly && !!result.data.items.find(item => item.object === source)?.actions.includes('update')} />}
              </Tabs.Panel>)}
            </Tabs.Root>}
        <ButtonControl label={t('close')} appearance={dialogSecondary(dark)} disabled={busy} onClick={close} />
      </div>
    </FieldSet>
  </Modal>
}

function Assignments({ id, dark, csrfToken, object, editable, field, target, inverse }: Props &
  Pick<Binding, 'field' | 'target'> & { object: Identity; editable: boolean; inverse: boolean }) {
  const { problem, t, i18n } = useIntegrationLabels(dark)
  const subject = useSubject()
  const saving = useIsMutating({ mutationKey: ['membership', id] }) > 0
  const [input, type] = useState('')
  const [search, find] = useState('')
  useEffect(() => {
    if (!input.trim()) { find(''); return }
    const timer = setTimeout(() => find(input.trim()), 200)
    return () => clearTimeout(timer)
  }, [input])
  const schema = useQuery({
    ...quiet, queryKey: ['crm', 'schema', subject, object],
    queryFn: async ({ signal }) => recordSchema.extend({ object: z.literal(object) }).parse(
      await request('records/' + object + '/schema', { method: 'GET' }, signal)),
  })
  if (schema.isError) return <Alert tone="error" dark={dark} title={problem(schema.error)} />
  if (!schema.data) return <ShellLoading>{t('loading')}</ShellLoading>
  const link = schema.data.fields[field]
  if (!link || link.targets && !link.targets.includes(target)) return <Alert tone="warning" dark={dark} title={t('denied')} />
  const List = inverse ? AssignmentList : MemberList
  return <div className="grid min-w-0 gap-2">
    <TextEntry dark={dark} label={i18n._('identity.search')} required={false} value={input} change={type} disabled={saving} />
    {input.trim() !== search ? <ShellLoading>{t('loading')}</ShellLoading> :
      <List id={id} dark={dark} csrfToken={csrfToken} schema={schema.data} target={target} field={field}
        search={search} canChange={editable && link.update} />}
  </div>
}

function useMembershipChange({ schema, csrfToken, id, field, target }: Screen & Binding) {
  const client = useQueryClient()
  return useMutation({
    ...quiet, mutationKey: ['membership', id],
    mutationFn: async ({ source, version, target: member, remove }: Change) => {
      // Replacing an array here could drop unprojected users and race a concurrent edit.
      const path = ['records', schema.object, source, 'relations', field, target, member].join('/')
      await request(path + '?version=' + version, { method: remove ? 'DELETE' : 'PUT', csrfToken })
    },
    onSettled: async () => {
      await Promise.all(['rights', 'memberships', 'catalog'].map(key =>
        client.invalidateQueries({ queryKey: ['crm', key] })))
    },
  })
}

function AssignmentList(props: Screen & Binding) {
  const { id, schema, csrfToken, dark, canChange, field, search } = props
  const { object } = schema
  const { text, problem, t, input, action } = useIntegrationLabels(dark)
  const result = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'memberships', 'inverse', object, field, id, schema.revision, search], initialPageParam: '',
    queryFn: ({ pageParam, signal }) => queryRecords(object, {
      fields: ['name', field], search: search || undefined, includeAvatar: false, includeCover: false,
      cursor: pageParam || undefined, limit: 50,
    }, csrfToken, signal),
    getNextPageParam: page => page.nextCursor || undefined,
  })
  const modify = useMembershipChange(props)
  if (result.isError) return <div className="grid gap-2">
    <Alert dark={dark} tone="error" title={problem(result.error)} />
    <ButtonControl label={t('retry')} appearance={input} onClick={() => void result.refetch()} />
  </div>
  if (!result.data) return <ShellLoading>{t('loading')}</ShellLoading>
  return <div className="grid max-h-[50dvh] grid-cols-1 gap-2 overflow-auto">
    {modify.isError && <Alert dark={dark} tone="error" title={problem(modify.error)} />}
    {!result.data.pages[0].items.length && <p>{text('none')}</p>}
    {result.data.pages.map((page, index) => <AssignmentPage {...props} key={index} rows={page.items}
      canChange={canChange} pending={modify.isPending || result.isFetching} change={modify.mutate} />)}
    {result.hasNextPage && <ButtonControl label={t('more')} appearance={action} disabled={result.isFetching}
      onClick={() => void result.fetchNextPage()} />}
  </div>
}

function AssignmentPage(props: Screen & Binding & {
  rows: Awaited<ReturnType<typeof queryRecords>>['items']
  pending: boolean
  change: (value: Change) => void
}) {
  const { canChange, rows, id, pending, change, field } = props
  const { text, input, t, problem, i18n } = useIntegrationLabels(props.dark)
  const rights = useCapabilities(props, canChange ? rows.map(row => row.id) : [])
  if (!rows.length) return null
  return <>
    {rights.isError && <Alert tone="error" dark={props.dark} title={problem(rights.error)} />}
    <RecordList readOnly label={i18n._('identity.memberships')} emptyLabel={text('none')} data={rows} rowId={row => row.id}>
      {row => {
      const title = typeof row.values.name === 'string' && row.values.name || row.id
      const members = readRelationMembers(row, field, 'many', '')
      const assigned = !!members?.some(item => item.canOpen && item.id === id)
      const grant = rights.data?.find(item => item.id === row.id)
      const edit = canChange && !rights.isError && grant?.actions.includes('update') && row.ruleStates?.[field]?.editable !== false
      return <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 whitespace-normal wrap-anywhere">{title}</span>
        {edit && members && (assigned || members.every(item => item.canOpen))
          ? <ButtonControl label={text(assigned ? 'remove' : 'assign') + ' · ' + title} appearance={input}
              disabled={pending || rights.isFetching || grant?.version !== row.version}
              onClick={() => change({ source: row.id, version: row.version, target: id, remove: assigned })} />
          : <span className="text-sm text-muted">{assigned ? t('yes') : members?.every(item => item.canOpen) ? t('no') : '—'}</span>}
      </div>
      }}
    </RecordList>
  </>
}

function MemberList(props: Screen & Binding) {
  const { id, schema, field, target, dark, csrfToken, canChange, search } = props
  const { object } = schema
  const { text, i18n, problem, t, action } = useIntegrationLabels(dark)
  const current = useQuery({
    ...quiet, queryKey: ['crm', 'memberships', 'members', object, field, id, schema.revision],
    queryFn: ({ signal }) => getRecord(object, id, { relation: field }, signal),
  })
  const row = current.data
  const members = row && readRelationMembers(row, field, 'many', t('record'))
  const linked = new Set(members?.flatMap(member => member.canOpen ? [member.id] : []))
  const rights = useCapabilities(props, canChange && row ? [id] : [], false, row?.version)
  const grant = rights.data?.find(item => item.id === id && item.version === row?.version)
  const edit = !!members && canChange && !rights.isError && !!grant?.actions.includes('update') &&
    row?.ruleStates?.[field]?.editable !== false
  // The target query enforces both endpoints' eligibility. The current
  // projection also contains members that are no longer eligible to add.
  const candidates = useInfiniteQuery({
    ...quiet, enabled: edit, initialPageParam: '',
    queryKey: ['crm', 'memberships', 'options', object, id, row?.version, field, target, search],
    queryFn: ({ pageParam, signal }) => queryRecords(target, {
      source: { object, id }, candidateField: field, search: search || undefined,
      includeAvatar: false, includeCover: false, cursor: pageParam || undefined, limit: 50,
    }, csrfToken, signal),
    getNextPageParam: page => page.nextCursor || undefined,
  })
  const modify = useMembershipChange(props)
  if (current.isError) return <div className="grid gap-2">
    <Alert dark={dark} tone="error" title={problem(current.error)} />
    <ButtonControl label={t('retry')} appearance={action} onClick={() => void current.refetch()} />
  </div>
  if (!row) return <ShellLoading>{t('loading')}</ShellLoading>
  if (!members) return <Alert dark={dark} tone="warning" title={t('denied')} />
  const available = candidates.data?.pages.flatMap(page => page.items.filter(item => !linked.has(item.id))) ?? []
  const matching = members.filter(item => item.label.toLocaleLowerCase().includes(search.toLocaleLowerCase()))
    .map((item, index) => ({ key: item.canOpen ? item.id : String(index), label: item.label, id: item.canOpen ? item.id : undefined }))
  const disabled = modify.isPending || current.isFetching || rights.isFetching
  const version = row.version
  function member(title: string, remove: boolean, memberId?: string) {
    return <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-2">
      <span className="min-w-0 whitespace-normal wrap-anywhere">{title}</span>
      {memberId && edit && <ButtonControl label={text(remove ? 'remove' : 'assign') + ' · ' + title} appearance={action}
        disabled={disabled || !remove && candidates.isFetching}
        onClick={() => modify.mutate({ source: id, version, target: memberId, remove })} />}
    </div>
  }
  return <div className="grid max-h-[50dvh] grid-cols-1 gap-2 overflow-auto">
    {modify.isError && <Alert dark={dark} tone="error" title={problem(modify.error)} />}
    {rights.isError && <Alert dark={dark} tone="error" title={problem(rights.error)} />}
    <h3 className="text-sm font-semibold">{i18n._('identity.memberships')}</h3>
    <RecordList readOnly label={i18n._('identity.memberships')} emptyLabel={text('none')} data={matching} rowId={item => item.key}>
      {item => member(item.label, true, item.id)}
    </RecordList>
    {edit && <>
      <h3 className="text-sm font-semibold">{i18n._('identity.matches')}</h3>
      {candidates.isError ? <>
        <Alert dark={dark} tone="error" title={problem(candidates.error)} />
        <ButtonControl label={t('retry')} appearance={action} onClick={() => void candidates.refetch()} />
      </> : candidates.isPending ? <ShellLoading>{t('loading')}</ShellLoading> : <>
        {(available.length > 0 || !candidates.hasNextPage) && <RecordList readOnly label={i18n._('identity.matches')}
          emptyLabel={text('none')} data={available} rowId={item => item.id}>
          {item => {
            const label = Object.values(item.values)[0]
            return member(typeof label === 'string' && label || item.id, false, item.id)
          }}
        </RecordList>}
        {candidates.hasNextPage && <ButtonControl label={t('more')} appearance={action}
          disabled={disabled || candidates.isFetching} onClick={() => void candidates.fetchNextPage()} />}
      </>}
    </>}
  </div>
}
