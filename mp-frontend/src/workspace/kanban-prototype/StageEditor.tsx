import { IconTrash } from '@tabler/icons-react'
import { useState } from 'react'
import { ButtonControl } from '../../ui/ActionControls'
import { ColorIconField } from '../../ui/ColorIconField'
import { MessageDialog } from '../../ui/feedback/Feedback'
import { SettingsDialog, useDialogChanges } from '../../ui/SettingsDialog'
import { Choice, TextEntry } from '../BuilderFields'
import { useLimits } from '../PipelineDialog'
import { kinds, readGraph, removeStage, saveStage, type Graph, type Stage } from '../pipeline-editor'
import { usePipelineLabels } from '../pipeline-labels'
import { definitionOf, graphOf, stageOf } from './Pipeline'
import { RuleFields } from './RuleFields'
import { dark, type Board, type Edit, type Lane } from './model'

// Use the pipeline editor's graph operations, with the same palette and
// entry/exit controls as the other boards. The story only edits existing stages.
export function StageEditor({ board, lane, change, close }: {
  board: Board; lane: Lane; change: Edit; close: () => void
}) {
  const { t, action, primary, locale } = usePipelineLabels(dark)
  const graph = graphOf(board)
  const initial = stageOf(lane)
  const [draft, edit] = useState(lane)
  const [kind, select] = useState(initial.kind)
  const [index, move] = useState(board.lanes.indexOf(lane))
  const [confirm, ask] = useState(false)
  const limits = useLimits(dark, initial, graph.assignee)
  const dirty = useDialogChanges(draft, kind, index) || limits.dirty
  const name = draft.name.trim()
  const invalid = !name || [...name].length > 120 || !limits.valid
  function commit(next: Graph) {
    const lanes = next.stages.map((stage): Lane => {
      const value = stage.key === draft.id ? { ...draft, name } : board.lanes.find(item => item.id === stage.key)!
      return { ...value, stage, limit: String(stage.wip ?? ''), personal: String(stage.perAssignee ?? ''),
        outcome: stage.kind === 'success' ? 'completed' : stage.kind === 'failure' ? 'cancelled' : 'open' }
    })
    change({ lanes, transitions: next.transitions })
    close()
  }
  function apply() {
    if (invalid) return
    const next = saveStage(definitionOf(board, graph), graph, { ...initial, kind, ...limits.values },
      name, draft.color, index, undefined, locale)
    commit(readGraph(next)!)
  }
  return <SettingsDialog dark={dark} title={t('editStage')} dirty={dirty} onClose={close} cancelLabel={t('cancel')}
    onSave={apply} saveDisabled={invalid} onSubmit={apply} actions={<>
      {initial.kind === 'normal' && <ButtonControl className="order-first me-auto" label={t('remove')}
        appearance={{ ...action, tone: 'danger' }} leading={<IconTrash />} onClick={() => ask(true)} />}
      <ButtonControl type="submit" label={t('apply')} appearance={primary} disabled={invalid} />
    </>}>
    <div className="grid gap-3 @lg:grid-cols-2">
      <div className="flex items-end gap-2">
        <ColorIconField only="color" marker="dot" dark={dark} label={t('color')} color={draft.color}
          onChange={({ color }) => edit({ ...draft, color: color ?? 'neutral' })} />
        <TextEntry dark={dark} label={t('name')} value={draft.name} change={name => edit({ ...draft, name })} />
      </div>
      <TextEntry dark={dark} label={t('key')} value={lane.id} disabled change={() => {}} />
      <Choice dark={dark} label={t('kind')} items={kinds.filter(key => key !== 'normal' || initial.kind === 'normal')}
        display={key => t(key as Stage['kind'])} value={kind} change={key => select(key as Stage['kind'])} />
      <Choice dark={dark} label={t('position')} items={board.lanes.map((_, i) => String(i + 1))}
        value={String(index + 1)} change={value => move(Number(value) - 1)} />
    </div>
    {kind !== initial.kind && <p className="text-sm text-muted">{t('roleHint')}</p>}
    {limits.controls}
    <RuleFields board={board} lane={draft} update={edit} />
    {confirm && <MessageDialog open dark={dark} tone="error" size="md" title={t('deleteStage')}
      description={t('keepOption')} cancelLabel={t('cancel')} onClose={() => ask(false)}
      confirm={{ label: t('remove'), onClick: () => commit(removeStage(graph, lane.id)) }} />}
  </SettingsDialog>
}
