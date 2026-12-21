import { Menu } from '@base-ui/react/menu'
import { IconCheck, IconArrowFork, IconGitBranch, IconColumnInsertLeft, IconColumnInsertRight, IconSettings } from '@tabler/icons-react'
import { useState } from 'react'
import { ButtonControl, InputControl } from '../../ui/ActionControls'
import { ActionMenu, ActionSubmenu, commandGroups, type ActionMenuEntry } from '../../ui/ActionMenu'
import { menuItemClasses, SelectControl } from '../../ui/ChoiceControls'
import { ColorIconField } from '../../ui/ColorIconField'
import { defaultAppearance } from '../../ui/control-appearance'
import { CrmField } from '../../ui/CrmField'
import { MoreButton } from '../../ui/MoreButton'
import { SettingsDialog } from '../../ui/SettingsDialog'
import { canLink } from '../pipeline-editor'
import { graphOf } from './Pipeline'
import { StageEditor } from './StageEditor'
import { RuleFields } from './RuleFields'
import { dark, allowed, rules, t, type Board, type Edit, type Lane } from './model'

export function CheckItem({ label, checked, onChange }: {
  label: string; checked: boolean; onChange: (checked: boolean) => void
}) {
  return <Menu.CheckboxItem className={menuItemClasses() + ' outline-none'} checked={checked}
    onCheckedChange={onChange} closeOnClick={false}>
    <span className="grid size-4 shrink-0 place-items-center">
      <Menu.CheckboxItemIndicator><IconCheck aria-hidden size={16} stroke={2} /></Menu.CheckboxItemIndicator>
    </span>
    {label}
  </Menu.CheckboxItem>
}

type Action = 'edit' | 'stage' | 'left' | 'right'
export type LaneAction = { lane: Lane; action: Action }
type Props = { board: Board; change: Edit }
const operations = {
  edit: t('Настройки колонки'), stage: t('Настроить стадию'), left: t('Добавить колонку слева'), right: t('Добавить колонку справа'),
}
const icons = { edit: IconSettings, stage: IconGitBranch, left: IconColumnInsertLeft, right: IconColumnInsertRight }

function destinations(board: Board, lane: Lane, change: Edit): ActionMenuEntry[] {
  const pipeline = board.kind === 'pipeline'
  if (!pipeline && !rules.transitions) return []
  const graph = pipeline ? graphOf(board) : undefined
  const items = board.lanes.flatMap(target => {
    if (target === lane) return []
    const from = lane.id
    const to = target.id
    const checked = allowed(board, lane, target)
    if (graph && !checked && !canLink(graph, from, to)) return []
    const update = (patch: Partial<Lane>) => board.lanes.map(item => item === lane ? { ...item, ...patch } : item)
    function toggle(enable: boolean) {
      if (!pipeline) {
        const blocked = (lane.blocked ?? []).filter(id => id !== to)
        change({ lanes: update({ blocked: enable ? blocked : [...blocked, to] }) })
        return
      }
      // Disabling a route must not discard its roles, effects or processes.
      const active = board.transitions.find(edge => edge.from === from && edge.to === to)
      const saved = lane.paused?.find(edge => edge.to === to)
      const paused = (lane.paused ?? []).filter(edge => edge.to !== to)
      if (active && !enable) paused.push(active)
      const transitions = board.transitions.filter(edge => edge !== active)
      if (enable) transitions.push(saved ?? { from, to })
      change({ lanes: update({ paused }), transitions })
    }
    return [{ id: to, content: <CheckItem label={target.name} checked={checked} onChange={toggle} /> }]
  })
  return [{ id: 'transitions', content: <ActionSubmenu dark={dark} label={t('Разрешённые переходы')}
    icon={<IconArrowFork className="size-icon-sm" />} items={items} disabled={!items.length} /> }]
}

export function ColumnActions({ lane, show, board, change }: Props & { lane: Lane; show: (next: LaneAction) => void }) {
  const command = (action: Action) => {
    const Glyph = icons[action]
    return { id: action, label: operations[action], icon: <Glyph className="size-icon-sm" />, onClick: () => show({ lane, action }) }
  }
  const title = operations.edit + ' · ' + lane.name
  return <ActionMenu label={title} trigger={<MoreButton aria-label={title} />}
    appearance={{ ...defaultAppearance, dark, size: 'sm', variant: 'ghost' }}
    items={commandGroups<ActionMenuEntry>([command('edit'), ...board.kind === 'pipeline' ? [command('stage')] : []],
      [command('left'), command('right')], destinations(board, lane, change))} />
}

export const primary = { ...defaultAppearance, dark, variant: 'solid', tone: 'accent' } as const

export function ColumnDialog({ board, change, selection: { action, lane }, close }: Props & {
  selection: LaneAction; close: () => void
}) {
  const adding = action === 'left' || action === 'right'
  const [draft, edit] = useState<Lane>(() => adding ? {
    id: 'stage_' + crypto.randomUUID().slice(0, 8), color: '#8b5cf6', name: '', outcome: 'open',
  } : lane)
  if (action === 'stage') return <StageEditor board={board} lane={lane} change={change} close={close} />
  const title = operations[action] + (adding ? '' : ' · ' + lane.name)
  const duplicate = board.lanes.some(item => (adding || item !== lane) && item.name.toLowerCase() === draft.name.trim().toLowerCase())
  function submit() {
    if (!draft.name.trim() || duplicate) return
    const lanes = [...board.lanes]
    const index = lanes.indexOf(lane)
    lanes.splice(index + Number(action === 'right'), adding ? 0 : 1, { ...draft, name: draft.name.trim() })
    change({ lanes })
    close()
  }
  return <SettingsDialog dark={dark} title={title} onClose={close} onSubmit={submit} cancelLabel={t('Отмена')}
    actions={<ButtonControl type="submit" disabled={!draft.name.trim() || duplicate}
      label={adding ? t('Добавить') : t('Применить')} appearance={primary} />}>
    <div className="flex items-end gap-2">
      <ColorIconField only="color" marker="dot" dark={dark} label={t('Цвет колонки')} color={draft.color}
        onChange={({ color }) => edit({ ...draft, color: color ?? 'neutral' })} />
      <CrmField fieldType="text" widthUnits="full" dark={dark} label={t('Название колонки')}
        issue={duplicate ? t('Колонка с таким названием уже есть') : undefined}>
        {control => <InputControl {...control} autoFocus value={draft.name} onValueChange={name => edit({ ...draft, name })} />}
      </CrmField>
    </div>
    {board.kind === 'tasks' && <CrmField fieldType="enum" widthUnits="full" dark={dark} label={t('Действие с задачей')}>
      {control => <SelectControl {...control} width="full" items={['open', 'completed', 'cancelled']} emptyLabel="—"
        itemLabels={{ open: t('Оставить открытой'), completed: t('Завершить'), cancelled: t('Отменить') }}
        value={draft.outcome} onValueChange={value => edit({ ...draft, outcome: value as Lane['outcome'] })} />}
    </CrmField>}
    {board.kind !== 'pipeline' && <RuleFields board={board} lane={draft} update={edit} />}
    {board.kind === 'pipeline' && <div className="grid gap-2 sm:grid-cols-2">
      {(['limit', 'personal'] as const).map(key => <CrmField key={key} fieldType="integer" dark={dark} widthUnits="full"
        label={key === 'limit' ? t('Лимит на колонку') : t('Лимит на исполнителя')}>
        {control => <InputControl {...control} inputMode="numeric" value={draft[key] ?? ''}
          onValueChange={value => edit({ ...draft, [key]: value.replace(/\D/g, '') })} />}
      </CrmField>)}
    </div>}
  </SettingsDialog>
}
