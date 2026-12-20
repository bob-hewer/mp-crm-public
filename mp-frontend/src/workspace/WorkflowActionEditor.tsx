import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useState } from 'react'
import { Link } from 'react-router'
import type { z } from 'zod'
import { RecordRequestError, request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { SettingsDialog } from '../ui/SettingsDialog'
import { Alert } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { usePageAutosave } from './AutosaveNavigation'
import { Choice } from './BuilderFields'
import { Entry, Multiple, ObjectChoice, ParameterFields, PendingParameter, Toggle, useWorkflowCatalog, useWorkflowLabels } from './WorkflowFields'
import { ButtonSettings } from './WorkflowTriggerSettings'
import { quiet, useSubject, type Screen } from './runtime'
import type { CatalogItem } from './schema'
import { workflowIssueLabel } from './workflow-labels'
import { draftSchema, managedAction, scopes, workflowKey } from './workflow-model'

const endpoint = 'admin/workflow-actions/'
type ManagedAction = z.infer<typeof managedAction>
type Settings = ManagedAction['settings']
type Props = Pick<Screen, 'dark' | 'csrfToken'> & {
  initial?: string; items: CatalogItem[]; writable: boolean; canReadGraph: boolean
  close: () => void; saved: () => void
}

export function WorkflowActionEditor(props: Props) {
  const { dark, initial, close } = props
  const { w, t, action, problem } = useWorkflowLabels(dark)
  const subject = useSubject()
  const read = useQuery({
    ...quiet, queryKey: ['crm', 'managedAction', subject, initial], enabled: !!initial, staleTime: Infinity,
    queryFn: async ({ signal }) => managedAction.parse(await request(endpoint + workflowKey.parse(initial), { method: 'GET' }, signal)),
  })
  if (initial && !read.data) return <SettingsDialog dark={dark} title={w('actionSettings')} onClose={close}
    actions={read.isError && <ButtonControl label={t('retry')} appearance={action} onClick={() => void read.refetch()} />}>
    {read.isError ? <Alert inline tone="error" dark={dark} title={problem(read.error)} /> : <ShellLoading>{t('loading')}</ShellLoading>}
  </SettingsDialog>
  return <ActionForm {...props} source={read.data} />
}

function ActionForm({ dark, csrfToken, writable, canReadGraph, items, source, close, saved }: Props & { source?: ManagedAction }) {
  const { w, t, action, primary, problem } = useWorkflowLabels(dark)
  const client = useQueryClient()
  const subject = useSubject()
  const [key, setKey] = useState(source?.key ?? '')
  const [process, select] = useState(source?.process ?? '')
  const [original] = useState<Settings>(() => source?.settings ?? {
    label: '', object: items.find(item => item.navigation)?.object || items[0]?.object || '',
    scope: 'object', placements: ['button'],
  })
  const [settings, set] = useState(original)
  // Keep the object and scope in the draft when toggling global mode.
  const [global, setGlobal] = useState(original.scope === 'global')
  const objectScope = settings.scope === 'global' ? 'object' : settings.scope
  const [unfinished, count] = useState(0)
  const registerParameter = useCallback(() => {
    count(previous => previous + 1)
    return () => count(previous => previous - 1)
  }, [])
  const button = settings.placements?.includes('button')
  const api = settings.placements?.includes('api')
  const pick = !source && canReadGraph
  const list = useWorkflowCatalog(pick)
  const targets = !pick || list.isError ? [] : list.data?.pages.flatMap(page => page.items) ?? []
  const row = targets.find(item => item.key === process)
  // Take input defaults only when choosing a process. Editing an existing
  // action must never read or submit the graph, including an unfinished one.
  const needDefaults = !!api && pick && !!row?.hasPublishedInputs
  const inputs = useQuery({
    ...quiet, queryKey: ['crm', 'workflow', subject, process, true], enabled: needDefaults,
    queryFn: async ({ signal }) => draftSchema.parse(await request('admin/workflows/' + workflowKey.parse(process), { method: 'GET' }, signal)),
  })
  const defaults = needDefaults && inputs.data ? (inputs.data.publishedInputs ?? inputs.data.definition).parameters : undefined
  const targetScope = row?.publishedScope || row?.scope
  const incompatible = global && !!targetScope && targetScope !== 'object'
  const values: Settings = {
    ...settings, scope: global ? 'global' : objectScope, object: global ? '' : settings.object,
    button: button ? settings.button : undefined, parameters: api ? settings.parameters ?? defaults : undefined,
  }
  const inputError = needDefaults && inputs.error
  const validKey = workflowKey.safeParse(key).success
  const validProcess = workflowKey.safeParse(process).success
  const dirty = global !== (original.scope === 'global') || settings !== original || !source && (!!key || !!process)
  const save = useMutation({
    ...quiet,
    mutationFn: async () => managedAction.parse(await request(endpoint + key, {
      method: 'PUT', csrfToken, body: { revision: source?.revision ?? 0, process, settings: values },
    })),
    onSuccess: async () => {
      void client.invalidateQueries({ queryKey: ['crm', 'actions'] })
      await client.invalidateQueries({ queryKey: ['crm', 'workflows', subject] })
      saved()
    },
  })
  const edit = (patch: Partial<Settings>) => { save.reset(); set(previous => ({ ...previous, ...patch })) }
  const ready = validKey && validProcess && (!pick || !!row) && !!settings.label.trim() &&
    !incompatible && (global || !!settings.object && !!objectScope) &&
    !!settings.placements?.length && !unfinished && (!needDefaults || !inputs.isFetching && !inputError)
  const issue = save.error instanceof RecordRequestError && save.error.workflowIssue
  const changed = dirty || unfinished > 0
  usePageAutosave(changed || save.isPending, true)
  return <SettingsDialog dark={dark} title={source?.settings.label || w('newAction')} onClose={close}
    dirty={changed} busy={save.isPending} cancelLabel={writable ? t('cancel') : undefined}
    actions={writable && <ButtonControl label={w('save')} appearance={primary} disabled={save.isPending || !ready || !dirty}
      onClick={() => save.mutate()} />}>
    <p className="text-sm text-muted">{w('actionHelp')} {source && canReadGraph && !changed && !save.isPending &&
      <Link to={'/crm/workflows/' + source.process} className="crm-link">{w('editSteps')}</Link>}</p>
    {save.error && <Alert inline tone="error" dark={dark} title={issue ? w('invalid') : problem(save.error)}
      description={issue ? workflowIssueLabel(issue.input, w) : undefined} />}
    <fieldset disabled={!writable || save.isPending} className="grid min-w-0 gap-2">
      <div className="grid min-w-0 grid-cols-2 gap-2.5">
        <Entry dark={dark} label={w('actionName')} required value={settings.label} change={label => edit({ label })} />
        <Entry dark={dark} label={w('actionKey')} required value={key} disabled={!!source}
          change={value => { save.reset(); setKey(value) }} issue={key && !validKey ? w('keyRules') : undefined} />
      </div>
      {pick ? <>
        <Choice dark={dark} label={w('automation')} value={process} items={targets.map(item => item.key)}
          display={value => {
            const item = targets.find(target => target.key === value)
            return (item?.publishedLabel || item?.label || w('noLabel')) + ' · ' + value
          }} change={value => {
            const target = targets.find(item => item.key === value)
            if (!target) return
            select(value)
            edit({ parameters: undefined, object: target.publishedObject || target.object, scope: target.publishedScope || target.scope || 'object' })
          }} />
        {(list.error || inputError) && <Alert inline tone="error" dark={dark} title={problem(list.error || inputError)} />}
        {(list.hasNextPage || list.error || inputError) && <ButtonControl appearance={action} disabled={list.isFetching || inputs.isFetching}
          label={list.error || inputError ? t('retry') : w('more')}
          onClick={() => inputError ? void inputs.refetch() : list.error ? void list.refetch() : void list.fetchNextPage()} />}
      </> : <Entry dark={dark} required label={w('key')} value={process} disabled={!!source}
        change={value => { save.reset(); select(value) }} issue={process && !validProcess ? w('keyRules') : undefined} />}
      <Toggle dark={dark} label={w('global')} value={global} change={value => { save.reset(); setGlobal(value) }} />
      {incompatible && <Alert inline tone="warning" dark={dark} title={w('globalScope')} />}
      {!global && <div className="grid min-w-0 gap-2.5 @min-[420px]:grid-cols-2">
        <fieldset className="contents" disabled={pick}>
          <ObjectChoice dark={dark} items={items} value={settings.object} change={object => edit({ object })} />
        </fieldset>
        <Choice dark={dark} label={w('scope')} items={scopes} value={objectScope} display={w}
          change={scope => edit({ scope: scopes.find(item => item === scope) })} />
      </div>}
      <Multiple dark={dark} label={w('actionPlacement')} items={['button', 'api']} value={settings.placements ?? []}
        change={placements => edit({ placements })} display={w} />
      {button && <ButtonSettings dark={dark} value={settings.button ?? {}} expanded
        fallback={settings.label || w('launch')} change={button => edit({ button })} />}
      {api && <PendingParameter value={registerParameter}>
        <h3 className="text-sm font-semibold">{w('apiParameters')}</h3>
        <ParameterFields dark={dark} objects={items} value={values.parameters ?? {}} change={parameters => edit({ parameters })} />
      </PendingParameter>}
    </fieldset>
  </SettingsDialog>
}
