import { IconPlus } from '@tabler/icons-react'
import { useState } from 'react'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { Choice } from './BuilderFields'
import { WorkflowActionEditor } from './WorkflowActionEditor'
import { useWorkflowLabels, type useWorkflowCatalog } from './WorkflowFields'
import type { CatalogItem } from './schema'
import type { Definition, Parameters } from './workflow-model'

type Action = {
  key: string
  label: string
  object: string
  scope?: Definition['scope'] | 'global'
  parameters?: Parameters
}

export function ActionTrigger({ dark, csrfToken, items, value, list, outgoing, create, change }: {
  dark: boolean; csrfToken: string; items: CatalogItem[]; value: Definition; outgoing?: boolean
  list: ReturnType<typeof useWorkflowCatalog>; create?: boolean; change: (patch: Partial<Definition>) => void
}) {
  const { w, t, action, problem } = useWorkflowLabels(dark)
  const [creating, show] = useState(false)
  const [created, remember] = useState<Action>()
  const choices: Action[] = list.isError ? [] : list.data?.pages.flatMap(page => page.items)
    .filter(row => !row.process && !row.outgoingId && (row.scope === 'global' || items.some(item => item.object === row.object))) ?? []
  // The new action may be on a later page of the directory.
  if (created && !choices.some(item => item.key === created.key)) choices.push(created)
  function choose(item: Action) {
    const global = item.scope === 'global'
    change({
      actionKey: item.key, placements: undefined, button: undefined,
      object: global ? outgoing ? '' : value.object : item.object,
      scope: item.scope === 'global' ? 'object' : outgoing && item.scope === 'selection' ? 'record' : item.scope,
      parameters: item.parameters ?? value.parameters,
    })
  }
  return <div className="col-span-full! grid min-w-0 gap-1">
    <div className="flex min-w-0 items-end gap-1">
      <div className="min-w-0 flex-1">
        <Choice dark={dark} label={w('action')} value={value.actionKey ?? ''} items={choices.map(item => item.key)}
          display={key => {
            const item = choices.find(item => item.key === key)
            return item ? item.label + ' · ' + key : key
          }}
          change={key => {
            const item = choices.find(item => item.key === key)
            if (item) choose(item)
          }} />
      </div>
      {create && <ButtonControl label={w('newAction')} leading={<IconPlus />} appearance={action} onClick={() => show(true)} />}
    </div>
    {list.error && <Alert inline dark={dark} tone="error" title={problem(list.error)} />}
    {(list.hasNextPage || list.error) && <ButtonControl appearance={action} label={list.error ? t('retry') : w('more')}
      disabled={list.isFetching} onClick={() => list.error ? void list.refetch() : void list.fetchNextPage()} />}
    {creating && <WorkflowActionEditor dark={dark} csrfToken={csrfToken} items={items} writable
      defaults={{ object: value.object, scope: value.object ? value.scope || 'record' : 'global' }}
      close={() => show(false)} saved={row => {
        const item = { key: row.key, ...row.settings }
        remember(item)
        choose(item)
        show(false)
      }} />}
  </div>
}
