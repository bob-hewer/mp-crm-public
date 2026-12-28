import { Tabs } from '@base-ui/react/tabs'
import { useMutation } from '@tanstack/react-query'
import { useState } from 'react'
import { request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { ViewTab, ViewTabList } from '../ui/ViewTabs'
import { quiet } from './runtime'
import { useWorkflowLabels } from './WorkflowFields'

export function PublicationTabs<T>({ dark, versions, path, parse, open, disabled, version }: {
  dark: boolean; versions?: number[]; path: string; parse: (raw: unknown) => T
  open: (copy?: { source: T; version: number }) => void; disabled: boolean; version?: number
}) {
  const { w, action, problem } = useWorkflowLabels(dark)
  const [tab, select] = useState('editor')
  const load = useMutation({
    ...quiet, mutationFn: async (version: number) => ({ source: parse(await request(path + '?version=' + version, { method: 'GET' })), version }),
    onSuccess: copy => { if (!disabled) open(copy) },
  })
  if (!versions?.length) return null
  return <Tabs.Root value={tab} onValueChange={select} className="grid min-w-0 gap-1">
    <ViewTabList label={w('versions')} variant="pill" dark={dark}>
      <ViewTab value="editor" active={tab === 'editor'} name={version ? w('version') + ' ' + version : w('currentEditor')} />
      <ViewTab value="versions" active={tab === 'versions'} name={w('versions')} />
    </ViewTabList>
    <Tabs.Panel value="versions" className="flex max-h-32 flex-wrap gap-2 overflow-auto">
      {version && <ButtonControl label={w('currentEditor')} appearance={action} disabled={disabled || load.isPending} onClick={() => open()} />}
      {versions.map(value => <ButtonControl key={value} label={w('version') + ' ' + value} appearance={action}
        disabled={disabled || load.isPending} onClick={() => load.mutate(value)} />)}
      {load.isError && <Alert dark={dark} tone="error" title={problem(load.error)} />}
    </Tabs.Panel>
  </Tabs.Root>
}
