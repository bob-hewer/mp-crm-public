import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { IconDeviceFloppy, IconTrash } from '@tabler/icons-react'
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
import { frameLabels, type FrameLabels } from '../ui/card/card-frame-labels'
import { CardCanvas, CardHeaderButton, CardPanel, CardToolbar } from '../ui/card/CardFrame'
import { ShellLoading } from '../ui/shell/ShellLoading'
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
import { fieldVisible, label } from './schema'

type Props = Screen & {
  id: string; draft: boolean; admin: boolean; previous?: string; next?: string; refresh: () => void; onClose: () => void
}
const draftView = recordRow.pick({ id: true, values: true, ruleStates: true, relatedValues: true }).extend({
  revision: z.int().positive(), issues: issue.array().optional(),
  preview: z.array(z.object({ id: z.guid(), object: z.string(), values: recordRow.shape.values })).optional(),
})

// Keep the panel size while paging. Each address owns a fresh edit session.
export function Card(props: Props) {
  const { t, i18n } = useLabels(props.dark)
  const labels = frameLabels[i18n.locale === 'ru' ? 'ru' : 'en']
  const [expanded, expand] = useState(false)
  const [width, resize] = useState(initialCardLayout.width)
  return <CardPanel label={t('record')} resizeLabel={labels('resizeCard')} overlay
    layout={{ ...initialCardLayout, width }} onResize={resize} expanded={expanded}>
    <CardSession key={(props.draft ? 'draft' : 'record') + props.id} {...props} card={labels} expanded={expanded} expand={expand} />
  </CardPanel>
}

function CardSession(props: Props & { card: FrameLabels; expanded: boolean; expand: (expanded: boolean) => void }) {
  const { card, expanded, expand } = props
  const { schema, id, csrfToken, dark, draft, refresh, onClose } = props
  const { t, action, primary, i18n, problem } = useLabels(dark)
  const { object } = schema
  const client = useQueryClient()
  const navigate = useNavigate()
  const { search } = useLocation()
  const focusComments = z.guid().safeParse(new URLSearchParams(search).get('comment')).data
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<unknown>()
  const [discard, confirmDiscard] = useState(false)
  const [edits, setEdits] = useState<RecordValues>({})
  const [invalid, setInvalid] = useState<Record<string, string | undefined>>({})
  const [editing, configure] = useState(false)
  const [publishing, setPublishing] = useState(false)
  const [last, remember] = useState<RecordRow>()
  const [retry, remount] = useState(false)
  const panel = useRef<HTMLDivElement>(null)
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
  const error = server.error ?? save.error ?? rights.error ?? failure
  const failed = !draft && (['invalid', 'resync', 'revoked'].includes(live.status) || live.status === 'ready' && !row)
  const inputIssues = save.error instanceof RecordRequestError ? save.error.issues : current?.issues ?? []
  const labels = feedbackLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  const invalidInput = Object.values(invalid).some(Boolean)
  const disabled = save.isPending || invalidInput || editing
  const content = (projected: NonNullable<typeof row>) => <CardLayout key={expanded ? 'detail' : 'compact'} {...props}
    expanded={expanded} editing={editing} configure={configure} disabled={paused || blocked} publishing={setPublishing}
    focusComments={focusComments}
    stages={snapshot && !draft && <div inert={editing || pending} className="empty:hidden">
      <PipelineStrip key={snapshot.version} {...props} paused={paused} row={{ ...snapshot, object }} version={snapshot.version} />
    </div>}
    row={{ ...projected, object }} version={snapshot?.version} revision={current?.revision}
    writable={rights.isFetching ? canEdit : grants.includes('update')} issues={inputIssues}
    onOpen={(target, key) => { if (leaving()) void navigate('/crm/' + target + '/record/' + key) }}
    onChange={values => { save.reset(); setEdits(prev => ({ ...prev, ...values })) }}
    onInvalid={(key, message) => setInvalid(prev => ({ ...prev, [key]: message }))} />
  function neighbor(target?: string) {
    if (!target || blocked || editing || draft || paused || !snapshot) return
    return () => { if (leaving()) void navigate('/crm/' + object + '/record/' + target, { replace: true }) }
  }
  return <CardCanvas ref={panel}>
    <CardToolbar layout={initialCardLayout} t={card} dark={dark} expanded={expanded}
      zoomLabel={expanded ? t('collapse') : t('expand')} closeLabel={t('close')}
      previous={neighbor(props.previous)} next={neighbor(props.next)}
      expand={editing || blocked ? undefined : () => expand(!expanded)}
      close={blocked ? undefined : () => { if (leaving()) onClose() }}>
      {draft && current && <>
        {save.isSuccess && save.variables === 'draft' && <span role="status" className="text-sm text-muted">{t('saved')}</span>}
        <CardHeaderButton dark={dark} label={t('discard')} icon={<IconTrash />}
          onClick={save.isPending || editing ? undefined : () => confirmDiscard(true)} />
        <CardHeaderButton dark={dark} label={t('draft')} icon={<IconDeviceFloppy />}
          onClick={disabled || !dirty ? undefined : () => save.mutate('draft')} />
        <ButtonControl label={t('create')} appearance={primary} disabled={disabled} onClick={() => save.mutate('create')} />
      </>}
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
    </CardToolbar>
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
    {!failed && !row && !error && <ShellLoading>{t('loading')}</ShellLoading>}
    <FieldSet usage="card">
      <div className="relative flex min-h-0 flex-1 flex-col" inert={save.isPending}>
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
    {draft && current && <MessageDialog open={discard} tone="warning" dark={dark} title={t('discardCheck')} onClose={() => confirmDiscard(false)}
      confirm={{ label: t('discard'), onClick: () => { confirmDiscard(false); save.mutate('discard') } }} cancelLabel={t('cancel')} />}
  </CardCanvas>
}
