import { IconFolder, IconPlus, IconRefresh } from '@tabler/icons-react'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { z } from 'zod'
import { request } from '../records'
import { ButtonControl, dialogSecondary, InputControl } from '../ui/ActionControls'
import { CrmField } from '../ui/CrmField'
import { Modal } from '../ui/Modal'
import { RecordList } from '../ui/records/RecordList'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { Choice, TextEntry, useBuilderLabels } from './BuilderFields'
import { quiet, type Screen } from './runtime'

type Props = Pick<Screen, 'csrfToken' | 'dark'>
const root = 'admin/storage/'
const adapters = ['local', 's3', 'webdav', 'google_drive', 'yandex_disk'] as const
const purposes = ['files', 'backups', 'logs'] as const
const id = z.union([z.literal('local'), z.guid()])
const connection = z.object({ id, name: z.string(), type: z.enum(adapters) })
const assignment = z.object({ purpose: z.enum(purposes), primaryId: id, replicaId: id.nullable() })
const health = z.object({
  id, reachable: z.boolean(), health: z.enum(['healthy', 'degraded', 'unavailable']), pendingCopies: z.int().nonnegative(),
})
const report = z.object({ purpose: z.enum(purposes), primary: health, replica: health.nullable() })
const folder = z.object({ id: z.string(), name: z.string() })
const listing = z.object({ folders: folder.array(), nextCursor: z.string().optional() })
type Folder = z.infer<typeof folder>
type Connection = z.infer<typeof connection>
type Assignment = z.infer<typeof assignment>
type Health = z.infer<typeof health>
type Adapter = typeof adapters[number]

function useStorageLabels(dark: boolean) {
  const ui = useBuilderLabels(dark)
  return { ...ui, s: (key: string) => ui.i18n._('storage.' + key) }
}

function Purpose({ dark, csrfToken, value, connections, status, changed, canManage }: Props & {
  canManage: boolean
  value: Assignment; connections: Connection[]; status?: z.infer<typeof report>; changed: () => Promise<void>
}) {
  const { primary, s, problem } = useStorageLabels(dark)
  const [main, setMain] = useState(value.primaryId)
  const [copy, setCopy] = useState(value.replicaId)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<unknown>()
  const dirty = main !== value.primaryId || copy !== value.replicaId
  const ids = connections.map(item => item.id)
  const name = (id: string) => connections.find(item => item.id === id)?.name || s('none')
  function state(item?: Health | null) {
    return item && <p className="text-sm text-muted">{name(item.id)} · {s(item.health)} · {s('pending')} {item.pendingCopies}</p>
  }
  async function save() {
    setBusy(true)
    setFailure(undefined)
    try {
      await request(root + 'assignments/' + value.purpose, { method: 'PUT', csrfToken, body: { primaryId: main, replicaId: copy } })
      await changed()
    } catch (reason) { setFailure(reason) }
    finally { setBusy(false) }
  }
  return <fieldset className="grid gap-1" disabled={busy}>
    <legend className="mb-1 font-semibold">{s(value.purpose)}</legend>
    {canManage ? <div className="grid items-end gap-2 sm:grid-cols-[1fr_1fr_auto]">
      <Choice label={s('primary')} value={main} dark={dark} items={ids} display={name}
        change={id => { setMain(id); if (copy === id) setCopy(null) }} />
      <Choice label={s('replica')} value={copy ?? '-'} dark={dark} items={['-', ...ids.filter(id => id !== main)]}
        display={name} change={id => setCopy(id === '-' ? null : id)} />
      <ButtonControl label={s('save')} appearance={primary} disabled={busy || !dirty} onClick={() => void save()} />
    </div> : <div className="grid gap-1">
      <p>{s('primary')} · {name(value.primaryId)}</p>
      <p>{s('replica')} · {value.replicaId ? name(value.replicaId) : s('none')}</p>
    </div>}
    {state(status?.primary)}{state(status?.replica)}
    {!!failure && <Alert dark={dark} tone="error" title={problem(failure)} />}
  </fieldset>
}

const optionKeys: Record<Adapter, string[]> = {
  local: [],
  s3: ['bucket', 'region', 'endpoint', 'access_key_id', 'secret_access_key'],
  webdav: ['url', 'user', 'password'],
  google_drive: ['service_account_credentials', 'root_folder_id'],
  yandex_disk: ['access_token', 'user_id'],
}
const optional = new Set(['region', 'endpoint', 'user_id'])
const secrets = new Set(['password', 'secret_access_key', 'access_key_id', 'access_token', 'service_account_credentials'])

function ConnectionEditor({ dark, csrfToken, current, close, changed }: Props & {
  current?: Connection; close: () => void; changed: () => Promise<void>
}) {
  const { primary, action, s, t, problem } = useStorageLabels(dark)
  const [name, setName] = useState(current?.name ?? '')
  const [type, setType] = useState<Adapter>(current?.type ?? 'local')
  const [directory, setDirectory] = useState('')
  const [options, setOptions] = useState<Record<string, string>>({})
  const [stack, setStack] = useState<Folder[]>([])
  const [page, setPage] = useState<z.infer<typeof listing>>()
  const [folderName, setFolderName] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<unknown>()
  const drive = type === 'google_drive'
  const browse = drive || type === 'yandex_disk'
  const ready = optionKeys[type].every(key => optional.has(key) || options[key]?.trim())
  const title = s(current ? 'rotate' : 'add')
  // Draft credentials stay in this dialog, outside the query and mutation caches.
  async function run(operation: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setFailure(undefined)
    try { await operation() } catch (reason) { setFailure(reason) }
    finally { setBusy(false) }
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
      if (current) await request(root + 'connections/' + current.id + '/credentials', { method: 'PUT', csrfToken, body })
      else connection.parse(await request(root + 'connections', { method: 'POST', csrfToken, body: { ...body, name: name.trim() } }))
      await changed()
      close()
    })
  }
  return <Modal title={title} open onClose={() => { if (!busy) close() }}>
    <form className="grid max-h-full w-xl max-w-full gap-3 overflow-auto p-3" autoComplete="off"
      onSubmit={event => { event.preventDefault(); submit() }}>
      <h2 className="font-semibold">{title}</h2>
      <div className="grid gap-3" inert={busy}>
        <TextEntry label={s('name')} value={name} dark={dark} change={setName} disabled={!!current} />
        <Choice dark={dark} label={s('adapter')} value={type} items={adapters} display={s} disabled={!!current}
          change={value => {
            const next = adapters.find(item => item === value)
            if (next && type !== next) {
              setType(next); setOptions({}); setDirectory(''); setPage(undefined); setStack([]); setFailure(undefined)
            }
          }} />
        {optionKeys[type].map(key => {
          const secret = secrets.has(key)
          return <CrmField key={key} standalone widthUnits="full" dark={dark} label={s(key)}
            required={!optional.has(key)} fieldType={secret ? 'password' : 'short_text'}>
            {control => <InputControl {...control} type={secret ? 'password' : 'text'} autoComplete={secret ? 'new-password' : 'off'}
              value={options[key] ?? ''} onValueChange={value => { setOptions({ ...options, [key]: value }); setPage(undefined) }} />}
          </CrmField>
        })}
        <TextEntry label={s('directory')} dark={dark} value={directory} required={false} change={setDirectory} />
        {browse && <ButtonControl label={s('browse')} appearance={action} leading={<IconFolder />}
          disabled={!options[drive ? 'service_account_credentials' : 'access_token']} onClick={() => browseFolders([])} />}
        {page && <section className="grid gap-2">
          <div className="flex items-center gap-1">
            <ButtonControl label={t('back')} appearance={dialogSecondary(dark)} disabled={!stack.length} onClick={() => browseFolders(stack.slice(0, -1))} />
            <span className="truncate">{stack.map(item => item.name).join(' / ') || s(type)}</span>
            <ButtonControl label={s('select')} appearance={action} disabled={drive && !stack.length}
              onClick={() => select(stack.at(-1)?.id ?? '')} />
          </div>
          <div className="grid max-h-56 gap-1 overflow-y-auto">
            {page.folders.map(item => <ButtonControl key={item.id} label={item.name} appearance={action} leading={<IconFolder />}
              className="justify-start" onClick={() => browseFolders([...stack, item])} />)}
            {page.nextCursor && <ButtonControl label={t('more')} appearance={action} onClick={() => browseFolders(stack, page.nextCursor)} />}
          </div>
          {(!drive || !!stack.length) && <>
            <div className="flex items-end gap-1">
              <TextEntry dark={dark} value={folderName} label={s('folder')} change={setFolderName} required={false} />
              <ButtonControl label={s('createFolder')} appearance={action} disabled={!folderName.trim()}
                onClick={() => browseFolders(stack, undefined, folderName.trim())} />
            </div>
            <p className="text-sm text-muted">{s('immediate')}</p>
          </>}
        </section>}
      </div>
      {!!failure && <Alert tone="error" dark={dark} title={problem(failure)} />}
      <div className="flex justify-end gap-2">
        <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} disabled={busy} onClick={close} />
        <ButtonControl label={s('save')} type="submit" appearance={primary} disabled={!ready || !name.trim() || busy || !!page} />
      </div>
    </form>
  </Modal>
}

export function Storage(props: Props & { canManage?: boolean; canRead?: boolean }) {
  const { dark, csrfToken, canManage = true, canRead = true } = props
  const { s, action, primary, t, problem } = useStorageLabels(dark)
  const [editor, edit] = useState<Connection | 'new'>()
  const [remove, confirm] = useState<Connection>()
  const [failure, setFailure] = useState<unknown>()
  const [busy, setBusy] = useState(false)
  const read = useQuery({
    ...quiet, enabled: canRead, queryKey: ['crm', 'storage'], refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      const get = (path: string) => request(root + path, { method: 'GET' }, signal)
      const [list, purposes] = await Promise.all([get('connections'), get('assignments')])
      return { connections: connection.array().parse(list), assignments: assignment.array().parse(purposes) }
    },
  })
  const check = useQuery({
    ...quiet, queryKey: ['crm', 'storage-health', read.dataUpdatedAt], enabled: false,
    queryFn: async ({ signal }) => report.array().parse(await request(root + 'status', { method: 'GET' }, signal)),
  })
  const changed = async () => { if (canRead) await read.refetch() }
  async function removeConnection(target: Connection) {
    setBusy(true)
    setFailure(undefined)
    try {
      await request(root + 'connections/' + target.id, { method: 'DELETE', csrfToken })
      await changed()
    } catch (reason) { setFailure(reason) }
    finally { setBusy(false) }
  }
  const { assignments, connections } = canRead && read.data || { connections: [], assignments: [] }
  const error = failure || read.error || check.error
  return <div className="min-h-0 flex-1 overflow-auto p-4">
    <div className="grid max-w-3xl gap-5">
      <div className="flex flex-wrap gap-2">
        {canManage && <ButtonControl label={s('add')} appearance={primary} leading={<IconPlus />} onClick={() => edit('new')} />}
        {canRead && <>
          <ButtonControl label={s('test')} appearance={action} disabled={!read.data || check.isFetching} onClick={() => void check.refetch()} />
          <ButtonControl label={t('reload')} iconOnly leading={<IconRefresh />} appearance={action} disabled={read.isFetching} onClick={changed} />
        </>}
      </div>
      {!!error && <Alert dark={dark} tone="error" title={problem(error)} />}
      {(read.isFetching || check.isFetching) && <ShellLoading>{t('loading')}</ShellLoading>}
      {assignments.map(value => <Purpose {...props} canManage={canManage} key={[value.purpose, value.primaryId, value.replicaId].join('/')}
        connections={connections} value={value} changed={changed} status={check.data?.find(item => item.purpose === value.purpose)} />)}
      {canRead && <section>
        <h2 className="font-semibold">{s('connections')}</h2>
        {!!connections.length && <RecordList readOnly label={s('connections')} emptyLabel={t('empty')}
          data={connections} rowId={item => item.id}>
          {item => <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <span className="min-w-0 flex-1 whitespace-normal wrap-anywhere">{item.name} · {s(item.type)}</span>
            {canManage && item.id !== 'local' && <>
              {item.type !== 'local' && <ButtonControl label={s('rotate')} appearance={action} onClick={() => edit(item)} />}
              <ButtonControl label={t('remove')} appearance={action}
                disabled={busy || assignments.some(value => value.primaryId === item.id || value.replicaId === item.id)}
                onClick={() => confirm(item)} />
            </>}
          </div>}
        </RecordList>}
      </section>}
      {canManage && editor && <ConnectionEditor {...props} current={editor === 'new' ? undefined : editor} close={() => edit(undefined)} changed={changed} />}
      <MessageDialog open={canManage && !!remove} dark={dark} size="md" tone="warning" title={s('delete') + ' ' + (remove?.name ?? '')}
        onClose={() => confirm(undefined)} cancelLabel={t('cancel')} confirm={{ label: t('remove'), onClick: () => {
          if (remove) void removeConnection(remove)
          confirm(undefined)
        } }} />
    </div>
  </div>
}
