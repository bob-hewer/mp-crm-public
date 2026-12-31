import { withdrawPublication } from './withdraw-publication'
import { PublicationTabs } from './PublicationTabs'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useCallback, useRef, useState } from 'react'
import { z } from 'zod'
import { RecordRequestError, request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { SettingsDialog } from '../ui/SettingsDialog'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { Choice } from './BuilderFields'
import { useIntegrationCatalog, useIntegrationLabels } from './Memberships'
import { OutgoingExample } from './OutgoingExample'
import { BindingSources, Entry, inspectorGrid, ParameterFields, PendingParameter, Toggle, useWorkflowLabels } from './WorkflowFields'
import { DirectRequestFields } from './WorkflowRequest'
import { WorkflowTriggerSettings } from './WorkflowTriggerSettings'
import { outgoingPath } from './integration-directory'
import { referenceLabels, workflowInputs, workflowIssueLabel } from './workflow-labels'
import { availableReferences, outgoingSettings, triggerKind, versionFields, type Definition } from './workflow-model'
import { quiet, type Screen, useSubject } from './runtime'
import type { CatalogItem } from './schema'

const stored = outgoingSettings.extend({ ...versionFields, id: z.guid(), revision: z.int().positive() })
type Snapshot = { source: z.infer<typeof stored>; version: number }
type Settings = z.infer<typeof outgoingSettings>
function ruleSettings(source: z.infer<typeof stored>) {
  const { id: _, revision: __, versions: _versions, workingVersion: _working, activeVersion: _active, ...settings } = source
  return settings
}

type Props = Pick<Screen, 'dark' | 'csrfToken'> & {
  canAddAction?: boolean; canEditAction?: boolean
  id?: string; origins: string[]; withdrawn: () => void; close: () => void; saved: () => void
}

export function OutgoingEditor(props: Props) {
  const { id, dark, close } = props
  const { t, text, problem } = useIntegrationLabels(dark)
  const [copy, open] = useState<Snapshot>()
  const [generation, refresh] = useState(0)
  const catalog = useIntegrationCatalog()
  const subject = useSubject()
  const result = useQuery({
    ...quiet, enabled: !!id, queryKey: ['crm', outgoingPath, subject, id],
    queryFn: async ({ signal }) => stored.parse(await request(outgoingPath + '/' + id, { method: 'GET' }, signal)),
  })
  const title = text(id ? 'editRule' : 'newRule')
  const objects = catalog.data?.items.filter(item => item.object !== 'User' && item.actions.includes('read')) ?? []
  const error = catalog.error ?? result.error
  if (catalog.error || result.error && !result.data || catalog.isPending || id && result.isPending) {
    return <SettingsDialog title={title} dark={dark} onClose={close}>
      {error ? <Alert tone="error" dark={dark} title={problem(error)} /> :
        <ShellLoading>{t('loading')}</ShellLoading>}
    </SettingsDialog>
  }
  async function reload() {
    await result.refetch({ throwOnError: true })
    refresh(value => value + 1)
  }
  return <RuleForm key={copy?.version ?? 'current-' + generation} reload={reload} version={copy?.version} open={open} {...props} objects={objects.map(item => ({ ...item, label: item.label || item.object }))} title={title} savedRule={copy?.source ?? result.data} />
}

function RuleForm({ version, reload, open, id: initialID, title, origins, canAddAction, canEditAction, dark, csrfToken, objects, close, saved, withdrawn, savedRule }: Props & {
  reload: () => Promise<void>; version?: number; open: (copy?: Snapshot) => void
  title: string; objects: CatalogItem[]; savedRule?: z.infer<typeof stored>
}) {
  const { text, action, primary, t, problem } = useIntegrationLabels(dark)
  const { w } = useWorkflowLabels(dark)
  const [checking, setChecking] = useState(false)
  const [id, identify] = useState(initialID)
  const [revision, advance] = useState(savedRule?.revision)
  const active = useRef(!version && !!savedRule?.active)
  const [confirmReload, askReload] = useState(false)
  const refresh = useMutation({ ...quiet, mutationFn: reload })
  const path = outgoingPath + '/' + id
  const withdraw = useMutation({
    ...quiet, mutationFn: async () => {
      if (!savedRule) throw new RecordRequestError(409)
      return withdrawPublication(savedRule,
        async () => stored.parse(await request(path, { method: 'PATCH', csrfToken, body: { revision, active: false } })),
        async () => stored.parse(await request(path, { method: 'GET' })),
        // A concurrent draft save can also deactivate the previous publication
        // and keep the same working version. Never adopt its revision blindly.
        next => !next.active && JSON.stringify(ruleSettings(next)) ===
          JSON.stringify({ ...ruleSettings(savedRule), active: false }))
    },
    onSuccess: next => { advance(next.revision); withdrawn() },
  })
  const [rule, set] = useState<Settings>(() => {
    if (savedRule) return ruleSettings(savedRule)
    return {
      label: '', object: objects[0]?.object ?? '', active: false, scope: objects.length ? 'record' : 'global',
      trigger: objects.length ? { events: ['create'] } : {},
      http: { method: 'POST', origin: origins[0], url: { literal: '' }, bodyMode: 'none' },
    }
  })
  const [unfinished, count] = useState(0)
  const [baseline, markSaved] = useState(rule)
  const dirty = baseline !== rule || !!unfinished
  const { mutate } = withdraw
  const withdrawOnce = useCallback(() => {
    if (active.current) {
      active.current = false
      mutate()
      set(current => ({ ...current, active: false }))
    }
  }, [mutate])
  const register = useCallback(() => {
    withdrawOnce()
    count(n => n + 1)
    return () => count(n => n - 1)
  }, [withdrawOnce])
  function patch(change: Partial<Settings>) {
    withdrawOnce()
    set(current => ({ ...current, ...change, active: false }))
  }
  const { http, label, object, trigger, scope } = rule
  const definition: Definition = { label, object, trigger, actionKey: rule.actionKey, scope: scope === 'global' ? 'object' : scope, parameters: rule.parameters, start: '', nodes: {} }
  const [source, select] = useState(() => triggerKind(definition) === 'subworkflow' ? 'action' : triggerKind(definition))
  const kinds = new Map([['context.actor', 'uuid'], ['context.id', 'uuid'], ['context.version', 'integer'],
    ['context.from', 'text'], ['context.to', 'text']])
  for (const [name, param] of Object.entries(rule.parameters ?? {})) kinds.set('input.' + name, param.kind)
  const keys = availableReferences(definition, '')
  const labels = referenceLabels(definition, '', keys, w)
  const save = useMutation({
    ...quiet, mutationFn: async (publish: boolean) => {
      const body = z.encode(outgoingSettings, { ...rule, label: label.trim() })
      let target = { id, revision }
      if (!version && (dirty || !id)) {
        const next = stored.parse(await request(outgoingPath + (id ? '/' + id : ''), {
          method: id ? 'PUT' : 'POST', csrfToken, body: { ...body, revision, active: false, draft: true },
        }))
        target = next
        identify(next.id)
        advance(next.revision)
        markSaved(rule)
      }
      // PATCH resumes the previous publication. PUT validates these settings against the saved revision.
      if (publish) {
        try {
          await request(outgoingPath + '/' + target.id, {
            method: 'PUT', csrfToken, body: { ...body, revision: target.revision, fromVersion: version, active: true },
          })
        } catch (error) {
          withdrawn()
          throw error
        }
      }
    },
    onSuccess: saved,
  })
  const { additional } = rule
  const url = http.url && 'literal' in http.url ? http.url.literal : ''
  function validAddress(origin: string | undefined, keep: boolean | undefined, path = '') {
    return !!origin && origins.includes(origin) && (keep || !!path && !/[?#\s\\]/.test(path) &&
      (/^\/(?!\/)/.test(path) || path === origin || path.startsWith(origin + '/')))
  }
  const valid = !withdraw.isPending && !withdraw.isError && label.trim() && !unfinished && (scope === 'global' ? source === 'action' : objects.some(item => item.object === object)) &&
    (source === 'action' || triggerKind(definition) !== 'subworkflow') &&
    (source !== 'action' || http.bodyMode !== 'changes' && (rule.actionKey || savedRule && !savedRule.actionKey && !Object.keys(savedRule.trigger).length)) &&
    (scope === 'record' || !['record', 'fields', 'changes'].includes(http.bodyMode ?? '')) &&
    validAddress(http.origin, rule.keepURL, url) && (!additional ||
      validAddress(additional.origin, additional.keepURL, additional.url?.literal)) &&
    (http.bodyMode !== 'fields' || !!http.bodyFields?.length) && (http.bodyMode !== 'raw' || !!http.rawBody)
  // Keep focus while the initial PATCH is pending. Only writes and previews need the new revision.
  const busy = checking || save.isPending || refresh.isPending
  const conflict = withdraw.error instanceof RecordRequestError && withdraw.error.status === 409
  const canSave = !version && dirty && !!label.trim() && !unfinished && !withdraw.isPending && !withdraw.isError
  const current = !version && rule.active && savedRule?.activeVersion === savedRule?.workingVersion
  function submit() { if (canSave && !busy) save.mutate(false) }
  function replace(property: 'keepBody' | 'keepHeaders', caption: string) {
    if (!rule[property]) return
    return <div className="col-span-full! flex flex-wrap items-center gap-2">
      <ButtonControl appearance={action} label={text(caption)} onClick={() => patch({ [property]: undefined })} />
      <span className="text-sm text-muted">{text('hiddenValue')}</span>
    </div>
  }
  const clearPrivate = { keepHeaders: undefined, keepBody: undefined }
  const privateHint = rule.keepBody || rule.keepHeaders ? text('replacePrivate') : undefined
  function address(second?: Settings['additional']) {
    const caption = text(second ? 'additional' : 'primary')
    const keep = second ? second.keepURL : rule.keepURL
    const origin = second ? second.origin : http.origin
    const path = second ? second.url?.literal ?? '' : url
    return <section role="group" aria-label={caption} className="grid min-w-0 gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Toggle dark={dark} label={caption} value={second ? second.active : !rule.primaryDisabled}
          change={active => patch(second ? { additional: { ...second, active } } : { primaryDisabled: !active || undefined })} />
        {second && <ButtonControl label={text('removeAddress')} appearance={action} onClick={() => patch({ additional: undefined })} />}
      </div>
      <Choice dark={dark} label={w('httpOrigin')} items={origins} disabled={!origins.length || keep} value={origin ?? ''}
        change={origin => patch(second ? { additional: { ...second, origin } } : { http: { ...http, origin } })} />
      {(!origin || !origins.includes(origin)) && <Alert dark={dark} tone="error" title={w('httpOriginUnavailable')} />}
      {keep ? <div className="flex flex-wrap items-center gap-2">
        <ButtonControl appearance={action} label={text('replaceURL')} onClick={() => patch(second
          ? { ...clearPrivate, additional: { ...second, keepURL: undefined, url: { literal: '' } } }
          : { ...clearPrivate, keepURL: undefined, http: { ...http, url: { literal: '' } } })} />
        <span className="text-sm text-muted">{privateHint ?? text('hiddenValue')}</span>
      </div> : <Entry dark={dark} label={w('httpURL')} required value={path} maxLength={2048}
        issue={origin && origins.includes(origin) && !validAddress(origin, keep, path) ? text('invalidWebhookPath') : undefined}
        change={literal => patch(second ? { additional: { ...second, url: { literal } } } : { http: { ...http, url: { literal } } })} />}
    </section>
  }
  const addresses = <div className="col-span-full! grid gap-3">
    {address()}
    {additional ? address(additional) : <div className="flex flex-wrap items-center gap-2">
      <ButtonControl label={text('addAddress')} appearance={action} disabled={!origins.length} onClick={() => patch({
        ...clearPrivate, additional: { active: true, origin: origins[0], url: { literal: '' } },
      })} />
      {privateHint && <span className="text-sm text-muted">{privateHint}</span>}
    </div>}
    <p className="text-sm text-muted">{text('pauseAddress')}</p>
  </div>
  const issues = workflowInputs(save.error).map(issue => workflowIssueLabel(issue.input, w))
  return <SettingsDialog title={title} dark={dark} wide busy={busy} closingDisabled={withdraw.isPending} dirty={dirty} onClose={close}
    cancelLabel={t('cancel')} onSubmit={submit} onSave={submit} saveDisabled={!canSave}
    actions={<>
      {(dirty || !current) && <span className="text-sm text-muted">{w(dirty ? 'unsaved' : 'notPublished')}</span>}
      {!version && <ButtonControl type="submit" label={w('save')} disabled={!canSave || busy} appearance={action} />}
      <ButtonControl label={w('publish')} disabled={!valid || current || busy} appearance={primary}
        leading={<span className={'size-2.5 rounded-full ring ring-current ' + (current ? 'bg-green-500' : 'bg-yellow-400')} />}
        loading={withdraw.isPending ? 'left' : undefined}
        onClick={() => save.mutate(true)} />
    </>}>
    <div className="@container/inspector grid gap-2">
      {id && <PublicationTabs dark={dark} versions={savedRule?.versions} path={outgoingPath + '/' + id}
        parse={raw => stored.parse(raw)} open={open} disabled={busy || dirty || withdraw.isPending} version={version} />}
      {withdraw.isError && <>
        <Alert tone="error" dark={dark} title={problem(refresh.error ?? withdraw.error)} />
        <ButtonControl label={t(conflict ? 'reload' : 'retry')} appearance={action} disabled={busy}
          onClick={() => conflict ? askReload(true) : withdraw.mutate()} />
      </>}
      {confirmReload && <MessageDialog open dark={dark} tone="warning" title={t('unsaved')}
        cancelLabel={t('cancel')} onClose={() => askReload(false)}
        confirm={{ label: t('confirm'), onClick: () => { askReload(false); refresh.mutate() } }} />}
      <h3 className="font-semibold">{w('triggerSettings')}</h3>
      <WorkflowTriggerSettings outgoing dark={dark} csrfToken={csrfToken} items={objects} current="" value={definition}
        canRead={false} editAction={false} subscribe={canEditAction} createAction={canAddAction} source={source} selectSource={select} change={d => patch({
          label: d.label, object: d.object, scope: !d.object ? 'global' : d.scope === 'record' ? 'record' : 'object',
          actionKey: d.actionKey, trigger: d.trigger ?? {}, parameters: d.actionKey || !d.trigger || triggerKind(d) === 'subworkflow' ? d.parameters : undefined,
          ...d.object !== object && http.bodyFields ? { http: { ...http, bodyFields: [] } } : {},
        })} />
      {source === 'action' && <PendingParameter value={register}>
        <h3 className="font-semibold">{w('parameters')}</h3>
        <ParameterFields dark={dark} objects={objects} value={rule.parameters ?? {}} change={parameters => patch({ parameters })} />
        {unfinished > 0 && <p className="text-sm text-muted">{w('finishParameter')}</p>}
      </PendingParameter>}
      <h3 className="font-semibold">{w('http')}</h3>
      <BindingSources value={{ keys, labels, kinds }}>
        <div className={inspectorGrid}>
          <DirectRequestFields dark={dark} definition={definition} node={{ kind: 'http', http }} kinds={kinds} allowed={origins}
            edit={change => { if (change.http) patch({ http: change.http }) }} fixed={{
              addresses,
              body: replace('keepBody', 'replaceBody'), headers: replace('keepHeaders', 'replaceHeaders'),
            }} />
        </div>
      </BindingSources>
      {!version && <OutgoingExample key={rule.object + ':' + rule.scope} path={outgoingPath} rule={rule} id={id} revision={revision}
        dark={dark} csrfToken={csrfToken} valid={!!valid} checking={setChecking} />}
    </div>
    {save.isError && <Alert tone="error" dark={dark} title={issues.length ? issues.join(' · ')
      : save.error instanceof RecordRequestError && save.error.status === 400 ? text('invalid') : problem(save.error)} />}
  </SettingsDialog>
}
