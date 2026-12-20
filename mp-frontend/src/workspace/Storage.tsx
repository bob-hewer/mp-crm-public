import { IconArrowUpRight, IconFolder, IconPlus, IconRefresh } from '@tabler/icons-react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { flushSync } from 'react-dom'
import { z } from 'zod'
import { RecordRequestError, request } from '../records'
import { ButtonControl, dialogSecondary, InputControl } from '../ui/ActionControls'
import { AttachmentControl } from '../ui/AttachmentControl'
import { buttonTone } from '../ui/button-preview'
import { Tag } from '../ui/Tag'
import { CrmField } from '../ui/CrmField'
import { SettingsDialog } from '../ui/SettingsDialog'
import { RecordList } from '../ui/records/RecordList'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { Choice, TextEntry, useBuilderLabels } from './BuilderFields'
import { quiet, useSubject, type Screen } from './runtime'
import { ProviderCatalog, ProviderIcon } from './ProviderCatalog'
import { useWorkspaceStorage } from './workspace-state'

type Props = Pick<Screen, 'csrfToken' | 'dark'>
const root = 'admin/storage/'
const adapters = ['local', 's3', 'webdav', 'google_drive', 'yandex_disk'] as const
const purposes = ['files', 'backups', 'logs'] as const
const id = z.union([z.literal('local'), z.guid()])
const connection = z.object({ id, name: z.string(), type: z.enum(adapters) })
const assignment = z.object({ purpose: z.enum(purposes), primaryId: id, replicaId: id.nullable() })
const selection = z.object({ original: assignment, primaryId: id, replicaId: id.nullable() })
  .refine(item => item.primaryId !== item.replicaId)
const catalogVisit = z.object({ purpose: z.enum(purposes).optional(), choices: selection.array().max(purposes.length) })
const visitKey = 'storage.catalogVisit'
const health = z.object({
  id, reachable: z.boolean(), health: z.enum(['healthy', 'degraded', 'unavailable']), pendingCopies: z.int().nonnegative(),
})
const report = z.object({ purpose: z.enum(purposes), primary: health, replica: health.nullable() })
const folder = z.object({ id: z.string(), name: z.string() })
const listing = z.object({ folders: folder.array(), nextCursor: z.string().optional() })
type Folder = z.infer<typeof folder>
type Connection = z.infer<typeof connection>
type Assignment = z.infer<typeof assignment>
type Selection = z.infer<typeof selection>
type Health = z.infer<typeof health>
export type Adapter = typeof adapters[number]

function useStorageLabels(dark: boolean) {
  const ui = useBuilderLabels(dark)
  return { ...ui, s: (key: string) => ui.i18n._('storage.' + key) }
}

// A round trip through the provider may reload the entire application. Keep
// just the picker IDs for this account and tab until the assignments return.
function useAssignmentChoices(catalog: boolean, canManage: boolean, loaded: boolean, go: (path: string) => void) {
  const storage = useWorkspaceStorage()
  const [visit] = useState(() => canManage ? storage.read(visitKey, catalogVisit) : undefined)
  const [choices, setChoices] = useState(visit?.choices ?? [])
  useEffect(() => {
    if (!canManage || !catalog && loaded) storage.write(visitKey, undefined)
  }, [storage, canManage, catalog, loaded])
  function openCatalog(purpose = choices.at(-1)?.original.purpose) {
    if (canManage) storage.write(visitKey, { purpose, choices })
    go('/storage-connections')
  }
  function select(original: Assignment, next?: Pick<Selection, 'primaryId' | 'replicaId'>) {
    setChoices(current => {
      const others = current.filter(item => item.original.purpose !== original.purpose)
      if (!next || next.primaryId === original.primaryId && next.replicaId === original.replicaId) return others
      return [...others, { original, ...next }]
    })
  }
  return { choices, select, openCatalog, purpose: visit?.purpose }
}

function Purpose({ dark, csrfToken, value, names, status, changed, canManage, picker }: Props & {
  canManage: boolean; picker: ReturnType<typeof useAssignmentChoices>
  value: Assignment; names: Map<string, string>; status?: z.infer<typeof report>; changed: () => Promise<void>
}) {
  const { primary, action, s, problem, t } = useStorageLabels(dark)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<unknown>()
  // A newer saved assignment takes precedence over the earlier selection.
  const choice = picker.choices.find(({ original }) => original.purpose === value.purpose &&
    original.primaryId === value.primaryId && original.replicaId === value.replicaId)
  const { primaryId: main, replicaId: copy } = choice ?? value
  const ids = [...names.keys()]
  const name = (id: string) => id === '-' ? s('none') : names.get(id) ?? s('unavailable')
  // Keep a missing selection visible. Otherwise Select can silently replace
  // the disappeared replica with its first option (no replica) on refresh.
  const primaryIds = names.has(main) ? ids : [main, ...ids]
  const replicaIds = ['-', ...ids.filter(id => id !== main)]
  if (copy && !names.has(copy)) replicaIds.push(copy)
  const missing = !names.has(main) || (copy !== null && !names.has(copy))
  function state(item?: Health | null) {
    return item && <p className="text-sm text-muted">{name(item.id)} · {s(item.health)} · {s('pending')} {item.pendingCopies}</p>
  }
  async function save() {
    if (busy || !choice || missing) return
    setBusy(true)
    setFailure(undefined)
    try {
      await request(root + 'assignments/' + value.purpose, { method: 'PUT', csrfToken, body: { primaryId: main, replicaId: copy } })
      await changed()
      picker.select(value)
    } catch (reason) { setFailure(reason) }
    finally { setBusy(false) }
  }
  return <fieldset className="grid min-w-0 gap-1" disabled={busy}>
    <legend className="mb-1 font-semibold">{s(value.purpose)}</legend>
    {canManage ? <div className="grid min-w-0 grid-cols-1 items-end gap-2 sm:grid-cols-2">
      <Choice label={s('primary')} value={main} dark={dark} items={primaryIds} display={name}
        change={id => picker.select(value, { primaryId: id, replicaId: copy === id ? null : copy })} />
      <Choice label={s('replica')} value={copy ?? '-'} dark={dark} items={replicaIds}
        display={name} change={id => picker.select(value, { primaryId: main, replicaId: id === '-' ? null : id })} />
      <div className="col-span-full flex flex-wrap items-center gap-1">
        <ButtonControl label={s('add')} leading={<IconPlus />} appearance={action} className="me-auto"
          autoFocus={picker.purpose === value.purpose} onClick={() => picker.openCatalog(value.purpose)} />
        {choice && <ButtonControl label={t('cancel')} appearance={action}
          onClick={() => { picker.select(value); setFailure(undefined) }} />}
        <ButtonControl label={s('save')} appearance={primary} disabled={busy || !choice || missing} onClick={() => void save()} />
      </div>
    </div> : <div className="grid gap-1">
      <p>{s('primary')} · {name(value.primaryId)}</p>
      <p>{s('replica')} · {value.replicaId ? name(value.replicaId) : s('none')}</p>
    </div>}
    {canManage && missing && <Alert inline dark={dark} tone="error" title={s('missingConnection')} />}
    {state(status?.primary)}{state(status?.replica)}
    {canManage && !!failure && <Alert dark={dark} tone="error" title={problem(failure)} />}
  </fieldset>
}

const probeKey = (subject: string | undefined, id: string) => ['crm', 'storage-probe', subject, id]

const optionKeys: Record<Adapter, string[]> = {
  local: [],
  s3: ['bucket', 'region', 'endpoint', 'access_key_id', 'secret_access_key'],
  webdav: ['url', 'user', 'password'],
  google_drive: ['service_account_credentials', 'root_folder_id'],
  yandex_disk: ['access_token', 'user_id'],
}
const optional = new Set(['region', 'endpoint', 'user_id'])
const secrets = new Set(['password', 'secret_access_key', 'access_key_id', 'access_token'])

function ConnectionEditor({ dark, csrfToken, current, type, close, changed }: Props & {
  type: Adapter; current?: Connection; close: () => void; changed: () => Promise<void>
}) {
  const { primary, action, s, t, problem } = useStorageLabels(dark)
  const client = useQueryClient()
  const subject = useSubject()
  const [name, setName] = useState(current?.name ?? '')
  const [directory, setDirectory] = useState('')
  const [options, setOptions] = useState<Record<string, string>>({})
  const [files, setFiles] = useState<File[]>([])
  const [stack, setStack] = useState<Folder[]>([])
  const [page, setPage] = useState<z.infer<typeof listing>>()
  const [folderName, setFolderName] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<unknown>()
  const drive = type === 'google_drive'
  const browse = drive || type === 'yandex_disk'
  const ready = optionKeys[type].every(key => optional.has(key) || options[key]?.trim())
  const title = s(current ? 'rotate' : 'add') + ' · ' + s(type)
  // Draft credentials stay in this dialog, outside the query and mutation caches.
  async function run(operation: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setFailure(undefined)
    try { await operation() } catch (reason) { setFailure(reason) }
    finally { setBusy(false) }
  }
  function changeAccount(files: File[]) {
    if (busy) return
    // Changing the account invalidates the previous folder, including a typed ID.
    setFiles(files)
    setOptions({})
    setDirectory('')
    setStack([])
    setPage(undefined)
    setFolderName('')
    void run(async () => {
      const file = files[0]
      if (!file || file.size > 16384) return
      try {
        const raw = await file.text()
        if (JSON.parse(raw)?.type === 'service_account') setOptions({ service_account_credentials: raw })
      } catch {
        // Never expose a JSON parser error containing parts of the key.
      }
    })
  }
  function browseFolders(path: Folder[], cursor?: string, create?: string) {
    const parent = path.at(-1)?.id
    const input = {
      type, parent, options: Object.fromEntries(Object.entries(options).filter(([key, value]) => key !== 'root_folder_id' && value)),
    }
    void run(async () => {
      if (create) {
        const created = folder.parse(await request(root + 'folders/create',
          { method: 'POST', csrfToken, body: { ...input, name: create } }))
        setPage({ folders: [created, ...(page?.folders ?? [])], nextCursor: page?.nextCursor })
        setFolderName('')
        return
      }
      const result = listing.parse(await request(root + 'folders/list', { method: 'POST', csrfToken, body: { ...input, cursor } }))
      setStack(path)
      setPage(cursor && page ? { ...result, folders: [...page.folders, ...result.folders] } : result)
      setFolderName('')
    })
  }
  const select = (value: string) => {
    if (drive) setOptions({ ...options, root_folder_id: value })
    else setDirectory(value)
    setPage(undefined)
  }
  function submit() {
    if (!name.trim() || !ready || busy || page) return
    void run(async () => {
      const body = { type, root: directory, options: Object.fromEntries(Object.entries(options).filter(([, value]) => value)) }
      if (current) {
        await request(root + 'connections/' + current.id + '/credentials', { method: 'PUT', csrfToken, body })
        // Invalidate only this account, including a check still using the old credentials.
        await client.resetQueries({ queryKey: probeKey(subject, current.id), exact: true })
      } else connection.parse(await request(root + 'connections', { method: 'POST', csrfToken, body: { ...body, name: name.trim() } }))
      await changed()
      close()
    })
  }
  const dirty = name !== (current?.name ?? '') || !!files.length ||
    !!directory || !!folderName || Object.values(options).some(Boolean)
  return <SettingsDialog dark={dark} title={title} dirty={dirty} busy={busy} onClose={close} onSubmit={submit}
    cancelLabel={t('cancel')} actions={
      <ButtonControl label={s('save')} type="submit" appearance={primary} disabled={!ready || !name.trim() || !!page} />
    }>
    <TextEntry label={s('name')} value={name} dark={dark} change={setName} disabled={!!current} />
    {current && <div className="text-sm text-muted wrap-anywhere">
      <p>{s('connectionId')} · {current.id}</p>
      <p>{s('sameDestination')}</p>
    </div>}
    {optionKeys[type].map(key => {
      if (key === 'service_account_credentials') return <CrmField key={key} standalone required disabled={busy}
        fieldType="files" widthUnits="full" dark={dark} label={s(key)}>
        {control => <AttachmentControl {...control} multiple={false} value={files} onValueChange={changeAccount}
          removeLabel={t('remove')} />}
      </CrmField>
      const secret = secrets.has(key)
      return <CrmField key={key} standalone widthUnits="full" dark={dark} label={s(key)}
        required={!optional.has(key)} fieldType={secret ? 'password' : 'short_text'}>
        {control => <InputControl {...control} type={secret ? 'password' : 'text'} autoComplete={secret ? 'new-password' : 'off'}
          value={options[key] ?? ''} onValueChange={value => { setOptions({ ...options, [key]: value }); setPage(undefined) }} />}
      </CrmField>
    })}
    {!!files.length && !busy && !options.service_account_credentials &&
      <Alert tone="error" dark={dark} title={s('invalidAccount')} />}
    <TextEntry label={s('directory')} dark={dark} value={directory} required={false} change={setDirectory} />
    {browse && <ButtonControl label={s('browse')} appearance={action} leading={<IconFolder />}
      disabled={!options[drive ? 'service_account_credentials' : 'access_token']} onClick={() => browseFolders([])} />}
    {page && <section className="grid gap-2">
      <div className="flex flex-wrap items-center gap-1">
        <ButtonControl label={t('back')} appearance={dialogSecondary(dark)} disabled={!stack.length} onClick={() => browseFolders(stack.slice(0, -1))} />
        <span className="truncate">{stack.map(item => item.name).join(' / ') || s(type)}</span>
        <ButtonControl label={s('select')} appearance={action} disabled={drive && !stack.length}
          onClick={() => select(stack.at(-1)?.id ?? '')} />
      </div>
      <div className="grid max-h-56 grid-cols-1 gap-1 overflow-y-auto">
        {page.folders.map(item => <ButtonControl key={item.id} label={drive ? item.name + ' · ' + item.id : item.name}
          appearance={action} leading={<IconFolder />} className="h-auto! justify-start! whitespace-normal! text-start wrap-anywhere" onClick={() => browseFolders([...stack, item])} />)}
        {page.nextCursor && <ButtonControl label={t('more')} appearance={action} onClick={() => browseFolders(stack, page.nextCursor)} />}
      </div>
      {(!drive || !!stack.length) && <>
        <div className="flex flex-wrap items-end gap-1">
          <TextEntry dark={dark} value={folderName} label={s('folder')} change={setFolderName} required={false} />
          <ButtonControl label={s('createFolder')} appearance={action} disabled={!folderName.trim()}
            onClick={() => browseFolders(stack, undefined, folderName.trim())} />
        </div>
        <p className="text-sm text-muted">{s('immediate')}</p>
      </>}
    </section>}
    {!!failure && <Alert tone="error" dark={dark} title={current && failure instanceof RecordRequestError &&
      failure.code === 'storage_conflict' ? s('wrongDestination') : problem(failure)} />}
  </SettingsDialog>
}

function ConnectionRow({ dark, item, assignments, duplicate, busy, rotate, remove }: {
  dark: boolean; item: Connection; assignments: Assignment[]; duplicate: boolean; busy: boolean
  rotate?: () => void; remove?: () => void
}) {
  const { s, action } = useStorageLabels(dark)
  const subject = useSubject()
  const check = useQuery({
    ...quiet, queryKey: probeKey(subject, item.id), enabled: false,
    queryFn: async ({ signal }) => {
      const result = await request(root + 'connections/' + item.id + '/status', { method: 'GET' }, signal)
      return z.object({ id: z.literal(item.id), reachable: z.boolean() }).parse(result)
    },
  })
  const uses = assignments.filter(value => value.primaryId === item.id || value.replicaId === item.id)
  function result() {
    if (check.isFetching) return { label: s('checking') }
    if (check.error) {
      const denied = check.error instanceof RecordRequestError && check.error.status === 403
      return { label: s('checkFailed'), tone: buttonTone(dark, 'red'), detail: s(denied ? 'checkDenied' : 'checkRetry') }
    }
    if (!check.data) return { label: s('unchecked') }
    if (!check.data.reachable) return { label: s('unavailable'), tone: buttonTone(dark, 'red'), detail: s('readFailed') }
    return { label: s('readable'), tone: buttonTone(dark, 'green'), detail: s('probe.' + item.type) }
  }
  const { label, tone, detail } = result()
  return <div className="flex min-w-0 flex-1 flex-wrap items-center gap-3 py-1.5 whitespace-normal wrap-anywhere">
    <ProviderIcon type={item.type} />
    <div className="min-w-0 flex-[1_1_9rem]">
      <h3 className="font-semibold">{item.name}</h3>
      <p className="text-sm">{s(item.type)}</p>
      {duplicate && <p className="text-sm text-muted">{item.id}</p>}
    </div>
    <div className="min-w-0 flex-[1_1_11rem] text-sm">
      {uses.length ? uses.map(value => <p key={value.purpose}>
        {s(value.purpose)} · {s(value.primaryId === item.id ? 'primary' : 'replica')}
      </p>) : <p className="text-muted">{s('unassigned')}</p>}
    </div>
    <div role="status" className="min-w-0 flex-[1_1_9rem]">
      <Tag shape="badge" label={label} appearance={{ dark, border: action.border, variant: 'soft', tone: tone ?? 'content' }} />
      {detail && <p className="text-sm">{detail}</p>}
    </div>
    <div className="flex flex-wrap items-center gap-1 @max-[32rem]:basis-full">
      <ButtonControl label={s('check')} appearance={action} disabled={check.isFetching} onClick={() => void check.refetch()} />
      {rotate && item.type !== 'local' && <ButtonControl label={s('rotate')} appearance={action} onClick={rotate} />}
      {remove && item.id !== 'local' && <ButtonControl label={s('remove')} appearance={{ ...action, tone: buttonTone(dark, 'red') }}
        disabled={busy || uses.length > 0} onClick={remove} />}
    </div>
  </div>
}

export function Storage(props: Props & { catalog: boolean; canManage: boolean; canRead: boolean; go: (path: string) => void }) {
  const { dark, csrfToken, catalog, canManage, canRead, go } = props
  const subject = useSubject()
  const { s, action, t, problem } = useStorageLabels(dark)
  const [editor, edit] = useState<{ type: Adapter; current?: Connection }>()
  const [remove, confirm] = useState<Connection>()
  const [failure, setFailure] = useState<unknown>()
  const [busy, setBusy] = useState(false)
  const read = useQuery({
    ...quiet, enabled: canRead, queryKey: ['crm', 'storage', subject], refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      const get = (path: string) => request(root + path, { method: 'GET' }, signal)
      const [list, purposes] = await Promise.all([get('connections'), get('assignments')])
      return { connections: connection.array().parse(list), assignments: assignment.array().parse(purposes) }
    },
  })
  const check = useQuery({
    ...quiet, queryKey: ['crm', 'storage-health', subject, read.dataUpdatedAt], enabled: false,
    queryFn: async ({ signal }) => report.array().parse(await request(root + 'status', { method: 'GET' }, signal)),
  })
  const picker = useAssignmentChoices(catalog, canManage, read.isSuccess, go)
  function closeEditor() {
    if (!picker.purpose || editor?.current) return edit(undefined)
    // Release the dialog's navigation guard before returning to System.
    flushSync(() => edit(undefined))
    go('/storage')
  }
  const changed = async () => { if (canRead) await read.refetch() }
  async function removeConnection(target: Connection) {
    if (busy) return
    setBusy(true)
    setFailure(undefined)
    try {
      await request(root + 'connections/' + target.id, { method: 'DELETE', csrfToken })
      confirm(undefined)
      await changed()
    } catch (reason) { setFailure(reason) }
    finally { setBusy(false) }
  }
  const { assignments, connections } = canRead && read.data || { connections: [], assignments: [] }
  const nameCounts = new Map<string, number>()
  for (const item of connections) nameCounts.set(item.name, (nameCounts.get(item.name) ?? 0) + 1)
  const duplicate = (item: Connection) => (nameCounts.get(item.name) ?? 0) > 1
  const names = new Map(connections.map(item => [item.id, duplicate(item) ? item.name + ' · ' + item.id : item.name]))
  const error = read.error || check.error
  const removalName = remove && (names.get(remove.id) ?? remove.name)
  const returnLabel = s('assignments') + (picker.purpose ? ' · ' + s(picker.purpose) : '')
  const removalError = failure instanceof RecordRequestError && failure.status === 409
    ? s('inUse') : failure ? problem(failure) : undefined
  const reload = canRead && <ButtonControl label={t('reload')} iconOnly leading={<IconRefresh />}
    appearance={action} disabled={read.isFetching} onClick={changed} />
  const feedback = <>
    {!!error && <Alert dark={dark} tone="error" title={problem(error)} />}
    {(read.isFetching || check.isFetching) && <ShellLoading>{t('loading')}</ShellLoading>}
  </>
  if (!catalog) return <div className="shell-page">
    <div className="grid max-w-3xl grid-cols-1 gap-5">
      <div className="flex flex-wrap gap-2">
        <ButtonControl label={s('openCatalog')} leading={<IconArrowUpRight />} appearance={{ ...action, tone: 'accent' }}
          onClick={() => picker.openCatalog()} />
        {canRead && <ButtonControl label={s('test')} appearance={action}
          disabled={!read.data || check.isFetching} onClick={() => void check.refetch()} />}
        {reload}
      </div>
      {feedback}
      {assignments.map(value => <Purpose {...props} key={[value.purpose, value.primaryId, value.replicaId].join('/')}
        picker={picker} names={names} value={value} changed={changed} status={check.data?.find(item => item.purpose === value.purpose)} />)}
    </div>
  </div>
  return <div className="shell-page">
    <div className="@container grid grid-cols-1 gap-5">
      <ProviderCatalog dark={dark} labels={s} connections={connections}
        add={canManage ? type => edit({ type }) : undefined} />
      <section className="grid grid-cols-1 gap-2">
        <header className="flex flex-wrap items-center gap-2 [&_button]:max-w-full [&_button]:whitespace-normal!">
          {canRead && <h2 className="me-auto flex items-center gap-2 font-semibold">
            {s('connections')}
            {read.data && <Tag shape="badge" appearance={{ dark, border: action.border, variant: 'soft' }} label={String(connections.length)} />}
          </h2>}
          {canManage && <ButtonControl label={s('addLocal')} appearance={action}
            leading={<IconPlus />} onClick={() => edit({ type: 'local' })} />}
          {canRead && <ButtonControl label={returnLabel} appearance={{ ...action, tone: 'accent' }}
            leading={<IconArrowUpRight />} onClick={() => go('/storage')} />}
          {reload}
        </header>
        {feedback}
        {canRead && read.data && <p className="text-sm text-muted">{s('checkLimits')}</p>}
        {canRead && read.data && <RecordList readOnly label={s('connections')} emptyLabel={t('empty')}
          data={connections} rowId={item => item.id}>
          {item => <ConnectionRow dark={dark} item={item} assignments={assignments} duplicate={duplicate(item)} busy={busy}
            rotate={canManage ? () => edit({ type: item.type, current: item }) : undefined}
            remove={canManage ? () => { setFailure(undefined); confirm(item) } : undefined} />}
        </RecordList>}
      </section>
      {canManage && editor && <ConnectionEditor {...props} {...editor} close={closeEditor} changed={changed} />}
      <MessageDialog open={canManage && !!remove} dark={dark} size="md" tone="error" title={s('delete') + ' ' + (removalName ?? '')}
        busy={busy} error={removalError}
        onClose={() => confirm(undefined)} cancelLabel={t('cancel')}
        confirm={{ label: s('remove'), onClick: () => { if (remove) void removeConnection(remove) } }} />
    </div>
  </div>
}
