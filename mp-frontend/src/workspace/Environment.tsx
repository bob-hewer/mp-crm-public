import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useContext, useEffect, useLayoutEffect, useState } from 'react'
import { z } from 'zod'
import { InstallationRestart } from '../installation-restart'
import { RecordRequestError, requestRaw } from '../records'
import { ButtonControl, InputControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { RecordTable } from '../ui/records/RecordTable'
import { textClasses } from '../ui/typography'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { useSettingsDraft } from './AutosaveNavigation'
import { useLocalSearch } from './local-search'
import { quiet, useLabels, useSubject, type Screen } from './runtime'

const origins = 'WORKFLOW_HTTP_ORIGINS'
const proxy = 'HTTP_TRUSTED_PROXY'
const source = z.enum(['default', 'file', 'process', 'argument'])
const variable = z.strictObject({
  name: z.string(), source: source.or(z.literal('override')),
  apply: z.enum(['restart', 'address', 'live']), editable: z.boolean(), pending: z.null(),
  oauthReady: z.boolean().optional(),
  unit: z.enum(['minutes', 'attempts', 'MiB']).optional(),
})
const variables = z.union([
  variable.extend({ value: z.string(), default: z.string(),
    original: z.strictObject({ source, value: z.string() }).optional() }),
  variable.extend({ configured: z.boolean(),
    original: z.strictObject({ source, configured: z.boolean() }).optional() }),
]).array()
type Variable = z.infer<typeof variables>[number]
const endpoint = 'admin/environment'
const browserOrigin = z.url({ protocol: /^https?$/ }).refine(value => new URL(value).origin === value)

async function readSnapshot(response: Response) {
  const rows = variables.parse(await response.json())
  const revision = response.headers.get('ETag')?.match(/^"([a-zA-Z0-9]+)"$/)?.[1]
  if (!revision && rows.some(row => row.apply === 'live')) throw new Error('Missing settings revision')
  const loginOrigin = browserOrigin.nullable().parse(response.headers.get('X-Settings-Login-Origin'))
  return { rows, revision, loginOrigin, restart: response.headers.get('X-Settings-Restart'), failure: response.headers.get('X-Settings-Failure') }
}

type Restart = { target?: string; loginOrigin?: string; revision: string; previous: string | null }

const emptyValues: Record<string, string> = {
  WORKFLOW_HTTP_ORIGINS: 'disabled', HTTP_TRUSTED_PROXY: 'directPeer',
  MPCRM_ENV_FILE: 'discovery',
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
  const [checking, setChecking] = useState<'save' | 'refresh'>()
  const [restart, setRestart] = useState<Restart>()
  const [waiting, setWaiting] = useState(false)
  const [reload, setReload] = useState(false)
  const [address, setAddress] = useState<string>()
  const loginOrigin = restart && address
  const busy = !!checking || !!restart
  const [failure, setFailure] = useState<unknown>()
  const [saved, setSaved] = useState(false)
  const dirty = Object.keys(edits).length > 0
  useSettingsDraft(dirty && !loginOrigin, busy && !loginOrigin)
  const restarting = useContext(InstallationRestart)
  const query = useQuery({
    ...quiet, queryKey, enabled: !dirty && !restart, staleTime: Infinity,
    queryFn: async ({ signal }) => readSnapshot(await requestRaw(endpoint, { method: 'GET' }, signal)),
  })
  const needsRestart = query.data?.rows.some(row => row.apply !== 'live' && edits[row.name] !== undefined)
  const applying = !!restart || checking === 'save' && needsRestart
  useLayoutEffect(() => {
    if (!restarting || !applying) return
    restarting.current = true
    return () => { restarting.current = false }
  }, [restarting, applying])
  // The raw save and status reads bypass the normal query error listener.
  // A denial must retire the editor and recheck the session and workspace.
  const denied = failure instanceof RecordRequestError && [401, 403].includes(failure.status)
  useEffect(() => {
    if (denied) void client.resetQueries({ queryKey: ['web', 'iam', 'auth'] })
  }, [client, denied])
  // Monitor only the authenticated read. A proxy disconnect is not evidence
  // of a failed launch, even when the PUT response itself went missing.
  useEffect(() => {
    if (!restart) return
    const controller = new AbortController()
    let timer: number
    const start = Date.now()
    async function check(attempt: Restart) {
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
        const current = await readSnapshot(await requestRaw(endpoint, { method: 'GET' }, signal))
        if (controller.signal.aborted) return
        if (current.restart && current.restart !== attempt.previous &&
          (!attempt.target || attempt.target === current.restart) &&
          (current.failure || current.revision === current.restart || current.loginOrigin)) {
          if (current.loginOrigin && !current.failure) {
            setAddress(current.loginOrigin)
            // A lost PUT can leave the target unknown until this first read.
            const pending = { ...attempt, target: current.restart, loginOrigin: current.loginOrigin }
            timer = window.setTimeout(() => void check(pending), 5000)
            return
          }
          setEdits({})
          setRestart(undefined)
          setReload(true)
          return
        }
        if (current.revision !== attempt.revision || Date.now() - start > 15000) {
          setFailure(new RecordRequestError(409))
          setRestart(undefined)
          return
        }
      } catch (error) {
        if (controller.signal.aborted) return
        if (error instanceof RecordRequestError && [401, 403].includes(error.status)) {
          setFailure(error)
          setRestart(undefined)
          return
        }
      }
      // The previous proxy route might already have been removed. A
      // received 202 still identifies the exact checked address.
      if (attempt.loginOrigin && Date.now() - start > 3000) setAddress(attempt.loginOrigin)
      setWaiting(true)
      timer = window.setTimeout(() => void check(attempt), Date.now() - start < 15000 ? 750 : 5000)
    }
    timer = window.setTimeout(() => void check(restart), 300)
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [restart])
  useEffect(() => {
    if (reload && !dirty && !busy) window.location.reload()
  }, [reload, dirty, busy])
  if (query.isPending) return <ShellLoading>{t('loading')}</ShellLoading>
  if (query.isError) return <div className="shell-page grid content-start justify-items-start gap-2">
    <Alert dark={dark} tone="error" title={problem(query.error)} />
    <ButtonControl appearance={action} label={t('reload')} onClick={() => void query.refetch()} />
  </div>

  const { rows: active, revision, restart: previous, failure: rollback } = query.data
  const conflict = failure instanceof RecordRequestError && failure.status === 409
  const invalid = failure instanceof RecordRequestError
    ? failure.issues[0] : undefined
  function edit(name: string, next: string | null | undefined) {
    const pending = { ...edits }
    if (next === undefined) delete pending[name]
    else pending[name] = next
    setEdits(pending)
    setSaved(false)
    if (!conflict) setFailure(undefined)
  }
  async function refresh() {
    setChecking('refresh')
    const result = await query.refetch()
    if (result.isSuccess) setFailure(undefined)
    setChecking(undefined)
  }
  async function save() {
    if (busy || !dirty || !revision || conflict) return
    setChecking('save')
    setWaiting(false)
    setAddress(undefined)
    setFailure(undefined)
    try {
      const changes = Object.entries(edits).map(([name, value]) => value === null ? { name, reset: true } : { name, value })
      const response = await requestRaw(endpoint, { method: 'PUT', csrfToken, body: { revision, changes } })
      if (response.status === 202) {
        const { revision: target, loginOrigin } = z.object({
          revision: z.string().min(1), loginOrigin: browserOrigin.optional(),
        }).parse(await response.json())
        setRestart({ target, revision, previous, loginOrigin })
        return
      }
      client.setQueryData(queryKey, await readSnapshot(response))
      setEdits({})
      setSaved(true)
    } catch (error) {
      if (needsRestart && (!(error instanceof RecordRequestError) || !error.code && [502, 503, 504].includes(error.status))) {
        setRestart({ revision, previous })
      } else setFailure(error)
    } finally { setChecking(undefined) }
  }

  function editor(item: Variable) {
    const secret = 'configured' in item
    const draft = edits[item.name]
    return <div className="grid min-w-48 gap-1 justify-items-start">
      {draft === null || draft === '' ? <span>{label(draft === null ? 'restoring' : emptyValues[item.name])}</span> :
        <InputControl label={item.name} appearance={{ ...input, size: 'sm' }}
          type={secret ? 'password' : 'text'} autoComplete={secret ? 'new-password' : 'off'}
          spellCheck={false} disabled={busy} value={draft ?? ''} placeholder={label('replace')}
          aria-invalid={invalid?.field === item.name} onValueChange={next => edit(item.name, next || undefined)} />}
      {(item.name === origins || item.name === proxy) && !secret && item.value !== '' && draft === undefined &&
        <ButtonControl label={label(item.name === proxy ? 'useDirectPeer' : 'disableDirect')} appearance={action} disabled={busy} onClick={() => edit(item.name, '')} />}
      {draft !== undefined ? <ButtonControl label={label('undo')} appearance={action} disabled={busy}
        onClick={() => edit(item.name, undefined)} /> : item.source === 'override' &&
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
  function settingSource(item: Variable) {
    const from = item.original
    if (!from) return label(item.source)
    return <div className="max-w-64 whitespace-normal wrap-anywhere">
      <span>{label(item.source)}</span>
      <div className="mt-1 text-muted">{label('original')} · <span>{label(from.source)}</span></div>
      <span>{'configured' in from ? label(from.configured ? 'configured' : 'absent') :
        from.value ? from.value + (item.unit ? ' ' + label(item.unit) : '') : label(emptyValues[item.name] ?? 'none')}</span>
    </div>
  }

  const term = search.trim().toLowerCase()
  const rows = active.filter(row => row.name.toLowerCase().includes(term) || label(row.name).toLowerCase().includes(term))
  return <div className="shell-page flex flex-col">
    <RecordTable label={i18n._('settings.environment')} emptyLabel={label('empty')} data={rows} rowId={row => row.name}
      renderCell={(item, column, content) => revision && item.editable && column === 'pending' ? editor(item) : content}
      columns={[
        { id: 'name', header: label('name'), cell: ({ row }) => <div className="min-w-56 max-w-80 whitespace-normal wrap-anywhere">
          <code className="text-xs font-semibold">{row.original.name}</code>
          <p className="mt-1 text-muted">{label(row.original.name)}</p>
          {'value' in row.original && row.original.oauthReady !== undefined &&
            <p className="mt-1 font-semibold">{label(row.original.oauthReady ? 'ready' : 'incomplete')}</p>}
        </div> },
        { id: 'current', header: label('current'), cell: ({ row }) => value(row.original, 'value') },
        { id: 'source', header: label('source'), cell: ({ row }) => settingSource(row.original) },
        { id: 'default', header: label('default'), cell: ({ row }) => value(row.original, 'default') },
        { id: 'pending', header: label('pending'), cell: ({ row }) => row.original.pending ?? label('none') },
        { id: 'apply', header: label('apply'), cell: ({ row }) =>
          <span className="block min-w-28 max-w-44 whitespace-normal">
            {!row.original.editable && <span className="block font-semibold">{label('operator')}</span>}
            {label(row.original.apply)}
          </span> },
      ]} />
    {failure !== undefined && <Alert inline dark={dark} tone="error"
      title={invalid ? invalid.field + ' · ' + label(invalid.code) : problem(failure)} />}
    {revision && <div className="mt-2 flex flex-wrap items-center gap-2">
      <ButtonControl appearance={primary} label={i18n._('settings.save')} disabled={busy || !dirty || conflict} onClick={() => void save()} />
      {conflict && <ButtonControl appearance={action} label={t('reload')} disabled={busy} onClick={() => void refresh()} />}
      {dirty && <ButtonControl appearance={action} label={t('cancel')} disabled={busy}
        onClick={() => { setEdits({}); if (!conflict) setFailure(undefined) }} />}
      {loginOrigin ? <span role="status" className="wrap-anywhere">
        {label('confirmAddress')}{' '}
        <a className={textClasses('link')} href={loginOrigin + '/crm/environment'} rel="noreferrer">{loginOrigin}</a>
      </span> : busy && <span role="status">{label(checking ? 'checking' : waiting ? 'waiting' : 'restarting')}</span>}
      {!busy && !dirty && !reload && (saved || previous && previous === revision) && <span role="status">{label('saved')}</span>}
      {!busy && !dirty && rollback && <Alert inline dark={dark} tone="error" title={label('rollback') + ' ' + label(rollback)} />}
    </div>}
  </div>
}
