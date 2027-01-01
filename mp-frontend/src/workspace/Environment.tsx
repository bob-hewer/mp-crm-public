import { Hint } from '../ui/Hint'
import { IconArrowBackUp, IconLinkOff, IconRestore } from '@tabler/icons-react'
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
  unit: z.enum(['minutes', 'attempts', 'MiB', 'hops']).optional(),
})
const variables = z.union([
  variable.extend({ value: z.string(), default: z.string(), effective: z.int().nonnegative().optional(),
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
  const invalid = failure instanceof RecordRequestError && failure.status === 400
    ? failure.issues.filter(issue => active.some(item => item.name === issue.field)) : []
  function edit(name: string, next: string | null | undefined) {
    const pending = { ...edits }
    if (next === undefined) delete pending[name]
    else pending[name] = next
    setEdits(pending)
    setSaved(false)
    if (!conflict) {
      const remaining = invalid.filter(issue => issue.field !== name)
      setFailure(remaining.length ? new RecordRequestError(400, 'invalid_environment', remaining) : undefined)
    }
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
    const { name } = item
    const editable = !!revision && item.editable
    const draft = edits[name]
    const secret = 'configured' in item
    const current = secret ? '' : item.value
    const original = secret ? '' : item.original?.value ?? item.default
    const value = draft === null ? original : draft ?? current
    const configured = secret && (draft === null ? item.original?.configured : item.configured)
    const placeholder = secret ? label(configured ? 'configured' : 'absent') : label(emptyValues[name] ?? 'none')

    function command(key: string, icon: React.ReactNode, next: string | null | undefined) {
      return <Hint content={label(key)} trigger={<ButtonControl iconOnly label={label(key)} leading={icon}
        appearance={{ ...action, size: 'xs', variant: 'ghost' }} disabled={busy} onClick={() => edit(name, next)} />} />
    }
    const field = <InputControl label={name} appearance={{ ...input, size: 'sm', fontSize: 'sm' }} readOnly={!editable}
      frameClassName={editable ? undefined : 'bg-record-header/60'}
      type={secret ? 'password' : 'text'} autoComplete={secret ? 'new-password' : 'off'}
      spellCheck={false} disabled={busy} value={value} placeholder={placeholder}
      aria-invalid={invalid.some(issue => issue.field === name)} onValueChange={next => {
        if (editable) edit(name, next === current ? undefined : next)
      }}
      endContent={editable && <>
        {draft === undefined && current !== '' && (name === origins || name === proxy) &&
          command(name === proxy ? 'useDirectPeer' : 'disableDirect', <IconLinkOff />, '')}
        {draft !== undefined ? command('undo', <IconArrowBackUp />, undefined) :
          item.source === 'override' && command('reset', <IconRestore />, null)}
      </>} />
    return <Hint content={draft !== undefined && !secret ? current || placeholder : undefined} trigger={<div>{field}</div>} />
  }

  const term = search.trim().toLowerCase()
  const rows = active.filter(row => row.name.toLowerCase().includes(term) || label(row.name).toLowerCase().includes(term))
  return <div className="shell-page flex flex-col [&_table]:table-fixed *:max-w-[640px]">
    <RecordTable label={i18n._('settings.environment')} emptyLabel={label('empty')} data={rows} rowId={row => row.name}
      pagination={{ dark, locale: i18n.locale, criteria: term }}
      renderCell={(item, column, content) => column === 'value' ? editor(item) : content}
      columns={[
        { id: 'name', header: label('name'), cell: ({ row }) =>
          <>
            <Hint content={label(row.original.name)} trigger={
              <code tabIndex={0} className="block whitespace-normal wrap-anywhere text-sm">{row.original.name}</code>
            } />
            {row.original.oauthReady !== undefined &&
              <span className="block whitespace-normal text-xs text-muted">{label(row.original.oauthReady ? 'ready' : 'incomplete')}</span>}
            {'effective' in row.original && row.original.effective !== undefined &&
              <span className="block whitespace-normal text-xs text-muted">
                {i18n._('environment.effectiveDepth', { depth: row.original.effective })}
              </span>}
          </> },
        { id: 'value', header: label('value'), cell: () => null },
      ]} />
    {failure !== undefined && <Alert inline dark={dark} tone="error"
      title={invalid.length ? invalid.map(issue => issue.field + ' · ' + label(issue.code)).join(' ') : problem(failure)} />}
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
