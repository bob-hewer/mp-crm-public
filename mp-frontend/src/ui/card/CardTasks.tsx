import type { ReactNode } from 'react'
import { Hint } from '../Hint'
import { RecordLabel, type RelationRecord } from '../RelationPicker'
import { Tag } from '../Tag'
import { buttonTone } from '../button-preview'
import { defaultAppearance } from '../control-appearance'
import { recordOutline, type RecordHierarchy } from '../records/record-outline'
import { useRowClick } from '../records/record-row'
import { RecordLine } from '../records/RecordLine'
import { useBranchDisclosure } from '../records/RecordList'
import { branchIndicator, visibleBranches } from '../records/SortableOutline'
import { textClasses } from '../typography'
import type { FrameLabels } from './card-frame-labels'

export type RelatedTask = {
  id: string
  parentId?: string
  title: string
  complete: boolean
  cancelled?: boolean
  hasState?: boolean
  stage?: string
  assignee?: RelationRecord | string | null
  date?: string
  onOpen: () => void
  completionLabel?: string
  completionDisabled?: boolean
  completionPending?: boolean
  actions?: ReactNode
  onComplete?: (checked: boolean) => void
}

export function CardTasks({ tasks, t, dark, hierarchy, label }: {
  tasks: readonly RelatedTask[]; t: FrameLabels; dark: boolean; label?: string
  hierarchy?: Pick<RecordHierarchy<RelatedTask>, 'completed' | 'countLabel' | 'toggleLabel'>
}) {
  const rowClick = useRowClick()
  const { collapsed, toggle } = useBranchDisclosure()
  const text = textClasses('body', 'sm')
  if (!tasks.length) return <p role="status" className={`py-6 text-center text-muted ${text}`}>{t('noTasks')}</p>
  const tree = recordOutline(tasks, task => task.id, { parentId: task => task.parentId })
  return (
    <ol aria-label={label ?? t('tasks')} className={`divide-y divide-divider overflow-clip rounded-lg ${text}`}>
      {visibleBranches(tree.siblings(), undefined, collapsed).map(({ node, depth, parentId }) => {
        const task = node.record
        const showState = task.hasState ?? !!task.onComplete
        return <li key={task.id} {...rowClick(task.onOpen)} aria-level={depth + 1} data-parent={parentId}
          style={{ marginInlineStart: `min(${depth * 0.5}rem, 25%)` }}
          className={`flex cursor-pointer items-center gap-1 pe-2 py-1.5 hover:bg-record-hover focus-within:bg-record-hover
          ${showState ? 'ps-1' : 'ps-2'}
          ${task.complete ? '[&_[data-record-title]]:line-through' : ''}`}>
          <RecordLine layout="twoLines" title={task.title} onOpen={task.onOpen}
            reference={null} detail={null} amount={null}
            selection={showState ? {
              dark, label: task.completionLabel ?? t('completeRecord') + ' ' + task.title,
              disabled: !task.onComplete || task.completionDisabled || task.completionPending, pending: task.completionPending,
              checked: task.complete || !!task.cancelled, cancelled: task.cancelled, onChange: checked => task.onComplete?.(checked),
            } : undefined}
            status={(task.complete || task.stage) && <Tag shape="badge" label={task.complete ? t('doneStage') : task.stage ?? ''} appearance={{
              dark, size: '2xs', state: 'normal', variant: 'soft', border: defaultAppearance.border,
              tone: buttonTone(dark, task.complete ? 'emerald' : 'blue'),
            }} />}
            person={task.assignee !== undefined && <span className="flex min-w-0 items-center gap-1.5">
              <span className="sr-only">{t('assignee')}</span>
              {typeof task.assignee === 'string' ? task.assignee :
                task.assignee ? <RecordLabel record={task.assignee} dark={dark} size="xs" /> : t('unassigned')}
            </span>}
            date={task.date && <Hint onlyOverflow content={task.date} trigger={
              <span className="block max-w-[35cqw] truncate">{task.date}</span>
            } />} />
          {hierarchy && branchIndicator(node, hierarchy, collapsed, toggle)}
          {task.actions}
        </li>
      })}
    </ol>
  )
}
