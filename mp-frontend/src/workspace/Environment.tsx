import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { z } from 'zod'
import { RecordRequestError, requestRaw } from '../records'
import { ButtonControl, InputControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { RecordTable } from '../ui/records/RecordTable'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { useSettingsDraft } from './AutosaveNavigation'
import { useLocalSearch } from './local-search'
import { quiet, useLabels, useSubject, type Screen } from './runtime'

const variable = z.strictObject({
  name: z.string(), source: z.enum(['default', 'file', 'process', 'argument', 'override']),
  apply: z.enum(['restart', 'deployment', 'address', 'live']), pending: z.null(),
  oauthReady: z.boolean().optional(),
  unit: z.enum(['minutes', 'attempts', 'MiB']).optional(),
})
const variables = z.union([
  variable.extend({ value: z.string(), default: z.string() }),
  variable.extend({ configured: z.boolean() }),
]).array()
type Variable = z.infer<typeof variables>[number]
const endpoint = 'admin/environment'

async function readSnapshot(response: Response) {
  const rows = variables.parse(await response.json())
  const revision = response.headers.get('ETag')?.match(/^"([a-zA-Z0-9]+)"$/)?.[1]
  if (!revision && rows.some(row => row.apply === 'live')) throw new Error('Missing settings revision')
  return { rows, revision }
}

const emptyValues: Record<string, string> = {
  WORKFLOW_HTTP_ORIGINS: 'disabled', HTTP_TRUSTED_PROXY: 'directPeer',
  MPCRM_ENV_FILE: 'discovery', COMPOSE_FILE: 'discovery',
  XDG_STATE_HOME: 'stateHome', XDG_RUNTIME_DIR: 'temporary',
  SSL_CERT_FILE: 'trustStore', SSL_CERT_DIR: 'trustStore',
}

export function Environment({ dark, csrfToken }: Pick<Screen, 'dark' | 'csrfToken'>) {
  const { i18n, input, action, primary, problem, t } = useLabels(dark)
  const [search] = useLocalSearch('environment')
  const client = useQueryClient()
  const queryKey = ['crm', 'environment', useSubject()]
  const label = (key: string) => i18n._('environment.' + key)
  // Keep unsaved secrets out of the query and mutation caches.
  const [edits, setEdits] = useState<Record<string, string | null>>({})
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<unknown>()
  const [saved, setSaved] = useState(false)
  const dirty = Object.keys(edits).length > 0
  useSettingsDraft(dirty, busy)
  const query = useQuery({
    ...quiet, queryKey, enabled: !dirty, staleTime: Infinity,
    queryFn: async ({ signal }) => readSnapshot(await requestRaw(endpoint, { method: 'GET' }, signal)),
  })
  if (query.isPending) return <ShellLoading>{t('loading')}</ShellLoading>
  if (query.isError) return <div className="shell-page grid content-start justify-items-start gap-2">
    <Alert dark={dark} tone="error" title={problem(query.error)} />
    <ButtonControl appearance={action} label={t('reload')} onClick={() => void query.refetch()} />
  </div>

  const { rows: active, revision } = query.data
  const conflict = failure instanceof RecordRequestError && failure.status === 409
  const invalid = failure instanceof RecordRequestError
    ? failure.issues.find(issue => issue.code === 'invalid_oauth_credential')?.field : undefined
  function edit(name: string, next: string | null) {
    const pending = { ...edits }
    if (next === '') delete pending[name]
    else pending[name] = next
    setEdits(pending)
    setSaved(false)
    if (!conflict) setFailure(undefined)
  }
  async function refresh() {
    setBusy(true)
    const result = await query.refetch()
    if (result.isSuccess) setFailure(undefined)
    setBusy(false)
  }
  async function save() {
    if (busy || !dirty || !revision || conflict) return
    setBusy(true)
    setFailure(undefined)
    try {
      const changes = Object.entries(edits).map(([name, value]) => value === null ? { name, reset: true } : { name, value })
      const response = await requestRaw(endpoint, { method: 'PUT', csrfToken, body: { revision, changes } })
      client.setQueryData(queryKey, await readSnapshot(response))
      setEdits({})
      setSaved(true)
    } catch (error) { setFailure(error) }
    finally { setBusy(false) }
  }

  function editor(item: Variable) {
    const secret = 'configured' in item
    const draft = edits[item.name]
    return <div className="grid min-w-48 gap-1 justify-items-start">
      {draft === null ? <span>{label('restoring')}</span> :
        <InputControl label={item.name} appearance={{ ...input, size: 'sm' }}
          type={secret ? 'password' : 'text'} autoComplete={secret ? 'new-password' : 'off'}
          spellCheck={false} disabled={busy} value={draft ?? ''} placeholder={label('replace')}
          aria-invalid={invalid === item.name} onValueChange={next => edit(item.name, next)} />}
      {draft !== undefined ? <ButtonControl label={label('undo')} appearance={action} disabled={busy}
        onClick={() => edit(item.name, '')} /> : item.source === 'override' &&
        <ButtonControl label={label('reset')} appearance={action} disabled={busy} onClick={() => edit(item.name, null)} />}
    </div>
  }

  function value(item: Variable, key: 'default' | 'value') {
    if ('configured' in item) {
      if (key === 'default') return label('none')
      return label(item.configured ? 'configured' : 'absent')
    }
    if (item[key] === '') return label(emptyValues[item.name] ?? 'none')
    return <span className="block min-w-24 max-w-64 whitespace-pre-wrap wrap-anywhere">
      {item[key]}{item.unit && ' ' + label(item.unit)}
    </span>
  }
  const term = search.trim().toLowerCase()
  const rows = active.filter(row => row.name.toLowerCase().includes(term) || label(row.name).toLowerCase().includes(term))
  return <div className="shell-page flex flex-col">
    <RecordTable label={i18n._('settings.environment')} emptyLabel={label('empty')} data={rows} rowId={row => row.name}
      renderCell={(item, column, content) => item.apply === 'live' && column === 'pending' ? editor(item) : content}
      columns={[
        { id: 'name', header: label('name'), cell: ({ row }) => <div className="min-w-56 max-w-80 whitespace-normal wrap-anywhere">
          <code className="text-xs font-semibold">{row.original.name}</code>
          <p className="mt-1 text-muted">{label(row.original.name)}</p>
          {'value' in row.original && row.original.oauthReady !== undefined &&
            <p className="mt-1 font-semibold">{label(row.original.oauthReady ? 'ready' : 'incomplete')}</p>}
        </div> },
        { id: 'current', header: label('current'), cell: ({ row }) => value(row.original, 'value') },
        { id: 'source', header: label('source'), cell: ({ row }) => label(row.original.source) },
        { id: 'default', header: label('default'), cell: ({ row }) => value(row.original, 'default') },
        { id: 'pending', header: label('pending'), cell: ({ row }) => row.original.pending ?? label('none') },
        { id: 'apply', header: label('apply'), cell: ({ row }) =>
          <span className="block min-w-28 max-w-44 whitespace-normal">{label(row.original.apply)}</span> },
      ]} />
    {failure !== undefined && <Alert inline dark={dark} tone="error"
      title={invalid ? invalid + ' · ' + label('invalid') : problem(failure)} />}
    {revision && <div className="mt-2 flex flex-wrap items-center gap-2">
      <ButtonControl appearance={primary} label={i18n._('settings.save')} disabled={busy || !dirty || conflict} onClick={() => void save()} />
      {conflict && <ButtonControl appearance={action} label={t('reload')} disabled={busy} onClick={() => void refresh()} />}
      {dirty && <ButtonControl appearance={action} label={t('cancel')} disabled={busy}
        onClick={() => { setEdits({}); if (!conflict) setFailure(undefined) }} />}
      {saved && <span role="status">{label('saved')}</span>}
    </div>}
  </div>
}
