import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { IconArrowsMaximize, IconArrowsMinimize, IconX } from '@tabler/icons-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { z } from 'zod'
import { useLiveRecords } from '../record-live'
import { issue, recordRow, recordNeedsReload, RecordRequestError, request, type RecordRow, type RecordValues } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { RecordFields } from '../ui/field-edit'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { describeIssue, feedbackLabels } from '../ui/feedback/messages'
import { FieldSet } from '../ui/field-presentation'
import { initialCardLayout } from '../ui/card/card-layout'
import { IdentityActions } from './Identity'
import { Favorite } from './Personal'
import { Presence } from './Presence'
import { Actions } from './Actions'
import { Lifecycle } from './Trash'
import { PipelineStrip } from './PipelineStrip'
import { CardLayout } from './CardLayout'
import { ResourceSchedule } from './ResourceSchedule'
import { quiet, type Screen, useCapabilities, useLabels } from './runtime'
import { display, fieldVisible, label } from './schema'

type Props = Screen & { id: string; draft: boolean; admin: boolean; refresh: () => void; onClose: () => void }
const draftView = recordRow.pick({ id: true, values: true, ruleStates: true, relatedValues: true }).extend({
  revision: z.int().positive(), issues: issue.array().optional(),
  preview: z.array(z.object({ id: z.guid(), object: z.string(), values: recordRow.shape.values })).optional(),
})

export function Card(props: Props) {
  const { schema, id, csrfToken, dark, draft, refresh, onClose } = props
  const { t, action, primary, i18n, problem } = useLabels(dark)
  const { object } = schema
  const client = useQueryClient()
  const navigate = useNavigate()
  const { search } = useLocation()
  const focusComments = z.guid().safeParse(new URLSearchParams(search).get('comment')).data
  const [expanded, expand] = useState(false)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<unknown>()
  const [discard, confirmDiscard] = useState(false)
  const [edits, setEdits] = useState<RecordValues>({})
  const [invalid, setInvalid] = useState<Record<string, string | undefined>>({})
  const [editing, configure] = useState(false)
  const [publishing, setPublishing] = useState(false)
  const [last, remember] = useState<RecordRow>()
  const [retry, remount] = useState(false)
  const panel = useRef<HTMLElement>(null)
  const draftPath = 'records/' + object + '/drafts/' + id
  const draftKey = ['crm', 'draft', draftPath]
  const server = useQuery({
    ...quiet, queryKey: draftKey, enabled: draft, refetchOnWindowFocus: false, refetchOnReconnect: false,
    queryFn: async ({ signal }) => draftView.extend({ id: z.literal(id) }).parse(await request(draftPath, { method: 'GET' }, signal)),
  })
  const live = useLiveRecords(draft || retry ? null : {
    object, id, csrfToken, query: { fields: Object.keys(schema.fields) }, onReset: refresh,
  })
  useLayoutEffect(() => { if (retry) remount(false) }, [retry])
  const paused = live.status === 'reconnecting'
  const snapshot = paused ? last : live.rows[0]
  useLayoutEffect(() => { remember(snapshot) }, [snapshot])
  const rights = useCapabilities(props, snapshot ? [id] : [], false, snapshot?.version)
  const [canEdit, setCanEdit] = useState(false)
  const grants = rights.data?.find(row => row.id === id && row.version === snapshot?.version)?.actions ?? []
  useLayoutEffect(() => {
    if (!rights.isFetching) setCanEdit(grants.includes('update'))
  }, [rights.data, rights.isFetching, snapshot?.version])
  const dirty = Object.keys(edits).length > 0 || Object.values(invalid).some(Boolean)
  const save = useMutation({
    mutationFn: async (operation: 'create' | 'draft' | 'discard') => {
      if (!server.data) throw new RecordRequestError(404)
      let { revision } = server.data
      if (operation === 'discard') {
        await request(draftPath + '?revision=' + revision, { method: 'DELETE', csrfToken })
        return
      }
      if (Object.keys(edits).length) {
        const accepted = draftView.extend({ id: z.literal(id) }).parse(await request(draftPath, {
          method: 'PATCH', csrfToken, body: { revision, values: edits },
        }))
        revision = accepted.revision
        client.setQueryData(draftKey, accepted)
        setEdits({})
      }
      if (operation === 'create') {
        return recordRow.parse(await request(draftPath + '/save', { method: 'POST', csrfToken, body: { revision } }))
      }
    },
    onSuccess(row, operation) {
      if (operation === 'discard') onClose()
      if (row) void navigate('/crm/' + object + '/record/' + row.id, { replace: true })
    },
  })
  const blocked = pending || save.isPending || publishing
  const leaving = () => !blocked && (!(dirty || editing || failure) || window.confirm(t('unsaved')))
  useEffect(() => {
    if (!dirty && !editing && !blocked && !failure) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true }
    const guard = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest('a[href]') && !panel.current?.contains(event.target) &&
        !leaving()) { event.preventDefault(); event.stopPropagation() }
    }
    window.addEventListener('beforeunload', warn)
    document.addEventListener('click', guard, true)
    return () => { window.removeEventListener('beforeunload', warn); document.removeEventListener('click', guard, true) }
  }, [dirty, editing, blocked, failure, i18n.locale])
  const current = server.data
  const defaults = current?.preview?.find(item => item.id === id && item.object === object)?.values
  const row = draft && current ? { ...current, values: { ...defaults, ...current.values, ...edits } } : snapshot
  const titleField = schema.titleField && schema.fields[schema.titleField]
  const title = row && titleField && display(titleField, row.values, schema.titleField)
  const error = server.error ?? save.error ?? rights.error ?? failure
  const failed = !draft && (['invalid', 'resync', 'revoked'].includes(live.status) || live.status === 'ready' && !row)
  const inputIssues = save.error instanceof RecordRequestError ? save.error.issues : current?.issues ?? []
  const labels = feedbackLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  const invalidInput = Object.values(invalid).some(Boolean)
  const disabled = save.isPending || invalidInput || editing
  const content = (projected: NonNullable<typeof row>) => <CardLayout key={expanded ? 'detail' : 'compact'} {...props}
    expanded={expanded} editing={editing} configure={configure} disabled={paused || blocked} publishing={setPublishing}
    focusComments={focusComments}
    row={{ ...projected, object }} version={snapshot?.version} revision={current?.revision}
    writable={rights.isFetching ? canEdit : grants.includes('update')} issues={inputIssues}
    onOpen={(target, key) => { if (leaving()) void navigate('/crm/' + target + '/record/' + key) }}
    onChange={values => { save.reset(); setEdits(prev => ({ ...prev, ...values })) }}
    onInvalid={(key, message) => setInvalid(prev => ({ ...prev, [key]: message }))} />
  return <section ref={panel} aria-label={t('record')} style={{ width: expanded ? '100%' : initialCardLayout.width }}
    className={'absolute inset-y-0 end-0 z-20 flex max-w-full flex-col bg-page ' + (expanded ? '' : 'border-s border-divider shadow-lg')}>
    <header className="flex min-h-12 items-center gap-1 border-b border-divider bg-surface px-2">
      <h2 className="min-w-0 flex-1 truncate px-1 font-semibold">{title || (draft ? t('new') : object)}</h2>
      {props.admin && !draft && snapshot && !paused && !editing &&
        <IdentityActions {...props} row={snapshot} disabled={blocked} />}
      {object === 'PlanningResource' && !draft && snapshot && !paused && !editing &&
        <ResourceSchedule dark={dark} csrfToken={csrfToken} row={snapshot} disabled={blocked} />}
      {!draft && snapshot && !paused && !editing && <>
        <Presence {...props} panel={panel} discussion={live.discussion} writable={grants.includes('update')} />
        <Favorite {...props} /><Actions {...props} />
      </>}
      {!draft && snapshot && !paused && !editing && (grants.includes('delete') || grants.includes('archive')) &&
        <Lifecycle {...props} row={snapshot} operation={grants.includes('delete') ? 'delete' : 'archive'} done={onClose} />}
      <ButtonControl label={expanded ? t('collapse') : t('expand')} iconOnly appearance={action}
        disabled={editing || blocked} leading={expanded ? <IconArrowsMinimize /> : <IconArrowsMaximize />} onClick={() => expand(!expanded)} />
      <ButtonControl label={t('close')} appearance={action} iconOnly leading={<IconX />} disabled={blocked}
        onClick={() => { if (leaving()) onClose() }} />
    </header>
    {paused && <Alert dark={dark} tone="warning" title={t('reconnect')} />}
    {!!error && <Alert dark={dark} tone="error" title={problem(error)}
      description={inputIssues.map(item => describeIssue(item, labels)).join(' ')} />}
    {failed && <Alert dark={dark} tone="warning" title={t('denied')} />}
    {(failed || !!error) && <ButtonControl appearance={action} label={t('reload')} onClick={() => {
      if (!leaving()) return
      save.reset(); setFailure(undefined); setEdits({}); setInvalid({}); configure(false)
      if (draft) void server.refetch()
      else { refresh(); remount(true) }
    }} />}
    {!failed && !row && !error && <p className="m-auto" role="status">{t('loading')}</p>}
    <FieldSet usage="card">
      {snapshot && !draft && <div inert={editing || pending} className="bg-surface">
        <PipelineStrip key={snapshot.version} {...props} paused={paused} row={{ ...snapshot, object }} version={snapshot.version} />
      </div>}
      <div className="relative min-h-0 flex-1 overflow-y-auto" inert={save.isPending}>
        {draft ? row && content(row) : snapshot && <RecordFields object={object} csrfToken={csrfToken} snapshot={snapshot}
          fieldLabel={name => {
            if (!Object.hasOwn(schema.fields, name) || snapshot.ruleStates?.[name]?.visible === false) return
            const field = schema.fields[name]
            if (fieldVisible(field, expanded ? 'detail' : 'compact')) return label(name, field)
          }}
          onPendingChange={setPending} onFailure={reason => { if (recordNeedsReload(reason)) setFailure(reason) }}
          paused={paused || rights.isFetching} error={t('error')} conflict={t('conflict')}>{content}</RecordFields>}
      </div>
    </FieldSet>
    {draft && current && <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-divider bg-surface p-2">
      {save.isSuccess && save.variables === 'draft' && <span role="status" className="text-sm text-muted">{t('saved')}</span>}
      <ButtonControl label={t('discard')} appearance={action} disabled={save.isPending || editing} onClick={() => confirmDiscard(true)} />
      <ButtonControl label={t('draft')} appearance={action} disabled={disabled || !dirty} onClick={() => save.mutate('draft')} />
      <ButtonControl label={t('create')} appearance={primary} disabled={disabled} onClick={() => save.mutate('create')} />
      <MessageDialog open={discard} tone="warning" dark={dark} title={t('discardCheck')} onClose={() => confirmDiscard(false)}
        confirm={{ label: t('discard'), onClick: () => { confirmDiscard(false); save.mutate('discard') } }} cancelLabel={t('cancel')} />
    </footer>}
  </section>
}
