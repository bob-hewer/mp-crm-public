import { IconSquare, IconSquareCheck, IconSquareX } from '@tabler/icons-react'
import { Hint } from '../Hint'
import { RecordLabel, type RelationRecord } from '../RelationPicker'
import { Tag } from '../Tag'
import { buttonTone } from '../button-preview'
import { defaultAppearance } from '../control-appearance'
import { useRowClick } from '../records/record-row'
import { RecordLine } from '../records/RecordLine'
import { textClasses } from '../typography'
import type { FrameLabels } from './card-frame-labels'

export type RelatedTask = {
  id: string
  title: string
  complete: boolean
  cancelled?: boolean
  hasState?: boolean
  stage?: string
  assignee?: RelationRecord | string | null
  date?: string
  onOpen: () => void
  onComplete?: (checked: boolean) => void
}

export function CardTasks({ tasks, t, dark }: { tasks: readonly RelatedTask[]; t: FrameLabels; dark: boolean }) {
  const rowClick = useRowClick()
  const text = textClasses('body', 'sm')
  if (!tasks.length) return <p role="status" className={`py-6 text-center text-muted ${text}`}>{t('noTasks')}</p>
  return (
    <ol aria-label={t('tasks')} className={`divide-y divide-divider overflow-clip rounded-lg ${text}`}>
      {tasks.map(task => (
        <li key={task.id} {...rowClick(task.onOpen)}
          className={`cursor-pointer px-2 py-1.5 hover:bg-record-hover focus-within:bg-record-hover
          ${task.complete ? '[&_[data-record-title]]:line-through' : ''}`}>
          <RecordLine layout="twoLines" title={task.title} onOpen={task.onOpen}
            reference={null} detail={null} amount={null}
            icon={!task.onComplete && task.hasState && (task.cancelled ? <IconSquareX aria-hidden /> :
              task.complete ? <IconSquareCheck aria-hidden /> : <IconSquare aria-hidden />)}
            selection={task.onComplete && {
              dark, label: t('completeRecord') + ' ' + task.title,
              checked: task.complete || !!task.cancelled, cancelled: task.cancelled, onChange: task.onComplete,
            }}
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
        </li>
      ))}
    </ol>
  )
}
