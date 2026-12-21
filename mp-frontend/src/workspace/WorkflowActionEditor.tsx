import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useState } from 'react'
import { Link } from 'react-router'
import { z } from 'zod'
import { RecordRequestError, request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { SettingsDialog } from '../ui/SettingsDialog'
import { Alert } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { usePageAutosave } from './AutosaveNavigation'
import { Choice } from './BuilderFields'
import { Entry, Multiple, ObjectChoice, ParameterFields, PendingParameter, Toggle, useWorkflowLabels } from './WorkflowFields'
import { ButtonSettings } from './ButtonSettings'
import { quiet, useSubject, type Screen } from './runtime'
import type { CatalogItem } from './schema'
import { workflowIssueLabel } from './workflow-labels'
import { managedAction, scopes, workflowKey } from './workflow-model'

const endpoint = 'admin/workflow-actions/'
type ManagedAction = z.infer<typeof managedAction>
type Settings = ManagedAction['settings']
type Props = Pick<Screen, 'dark' | 'csrfToken'> & {
  initial?: string; defaults?: Pick<Settings, 'object' | 'scope'>
  canEditOutgoing?: boolean; items: CatalogItem[]; writable: boolean; canReadGraph?: boolean
  close: () => void; saved: (action: ManagedAction) => void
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
  return <ActionForm {...props} source={read.data} writable={props.writable && (!read.data?.outgoingId || !!props.canEditOutgoing)} />
}

function ActionForm({ dark, csrfToken, writable, canReadGraph, defaults, items, source, close, saved }: Props & { source?: ManagedAction }) {
  const { w, t, action, primary, problem } = useWorkflowLabels(dark)
  const client = useQueryClient()
  const subject = useSubject()
  const [key, setKey] = useState(source?.key ?? '')
  // Old actions still target a process or webhook directly. New actions
  // are independent triggers and their subscribers own the association.
  const { process, outgoingId } = source ?? {}
  const [original] = useState<Settings>(() => source?.settings ?? {
    label: '', object: defaults?.object ?? (items.find(item => item.navigation)?.object || items[0]?.object || ''),
    scope: defaults?.scope ?? 'record', placements: ['button'],
  })
  const [settings, set] = useState(original)
  const [global, setGlobal] = useState(original.scope === 'global')
  const objectScope = settings.scope === 'global' ? 'record' : settings.scope
  const [unfinished, count] = useState(0)
  const registerParameter = useCallback(() => {
    count(previous => previous + 1)
    return () => count(previous => previous - 1)
  }, [])
  const button = settings.placements?.includes('button')
  const api = settings.placements?.includes('api')
  const values: Settings = {
    ...settings, scope: global ? 'global' : objectScope, object: global ? '' : settings.object,
    button: button ? settings.button : undefined, parameters: api ? settings.parameters : undefined,
  }
  const validKey = workflowKey.safeParse(key).success
  const dirty = global !== (original.scope === 'global') || settings !== original || !source && !!key
  const save = useMutation({
    ...quiet,
    mutationFn: async () => managedAction.parse(await request(endpoint + key, {
      method: 'PUT', csrfToken, body: { revision: source?.revision ?? 0, process, outgoingId, settings: values },
    })),
    onSuccess: async action => {
      client.setQueryData(['crm', 'managedAction', subject, action.key], action)
      void client.invalidateQueries({ queryKey: ['crm', 'actions'] })
      await client.invalidateQueries({ queryKey: ['crm', 'workflows', subject] })
      saved(action)
    },
  })
  const edit = (patch: Partial<Settings>) => { save.reset(); set(previous => ({ ...previous, ...patch })) }
  const ready = writable && dirty && validKey && !!settings.label.trim() && (global || !!settings.object && !!objectScope) &&
    !!settings.placements?.length && !unfinished && !save.isPending
  const submit = () => { if (ready) save.mutate() }
  const issue = save.error instanceof RecordRequestError && save.error.workflowIssue
  const changed = dirty || unfinished > 0
  usePageAutosave(!defaults && (changed || save.isPending), true)
  return <SettingsDialog dark={dark} title={source?.settings.label || w('newAction')} onClose={close}
    dirty={changed} busy={save.isPending} cancelLabel={writable ? t('cancel') : undefined}
    onSave={submit} saveDisabled={!ready}
    actions={writable && <ButtonControl label={w('save')} appearance={primary} disabled={!ready} onClick={submit} />}>
    {process && canReadGraph && !changed && !save.isPending &&
      <Link to={'/crm/workflows/' + process} className="crm-link">{w('editSteps')}</Link>}
    {save.error && <Alert inline tone="error" dark={dark} title={issue ? w('invalid') : problem(save.error)}
      description={issue ? workflowIssueLabel(issue.input, w) : undefined} />}
    <fieldset disabled={!writable || save.isPending} className="grid min-w-0 gap-2">
      <div className="grid min-w-0 grid-cols-2 gap-2.5">
        <Entry dark={dark} label={w('actionName')} required value={settings.label} change={label => edit({ label })} />
        <Entry dark={dark} label={w('actionKey')} required value={key} disabled={!!source}
          change={value => { save.reset(); setKey(value) }} issue={key && !validKey ? w('keyRules') : undefined} />
      </div>
      {!outgoingId && <Toggle dark={dark} label={w('global')} value={global} change={value => { save.reset(); setGlobal(value) }} />}
      {outgoingId && global && <p className="text-sm text-muted">{w('global')}</p>}
      {!global && <div className="grid min-w-0 gap-2.5 @min-[420px]:grid-cols-2">
        <fieldset className="contents" disabled={!!outgoingId}>
          <ObjectChoice dark={dark} items={items} value={settings.object} change={object => edit({ object })} />
        </fieldset>
        <Choice dark={dark} label={w('scope')} items={outgoingId ? objectScope === 'object' ? ['object'] : ['record', 'selection'] : scopes}
          disabled={!!outgoingId && objectScope === 'object'} value={objectScope} display={w}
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
