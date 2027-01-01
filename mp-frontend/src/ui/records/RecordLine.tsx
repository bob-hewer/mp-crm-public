import { Button } from '@base-ui/react/button'
import type { ReactNode } from 'react'
import { Hint } from '../Hint'
import { CheckboxControl } from '../ValueControls'
import { defaultAppearance } from '../control-appearance'
import { textClasses } from '../typography'

export const lineLayouts = ['singleLine', 'twoLines'] as const
export type LineLayout = typeof lineLayouts[number]

type LineCheck = { pending?: boolean; cancelled?: boolean; dark: boolean; label: string; checked: boolean; disabled?: boolean; onChange: (checked: boolean) => void }

type LineProps = {
  layout: LineLayout
  title: string
  reference?: ReactNode
  icon?: ReactNode
  branch?: ReactNode
  detail?: ReactNode
  status?: ReactNode
  person?: ReactNode
  date?: ReactNode
  amount?: ReactNode
  tags?: ReactNode
  /** Field slots are supplied from the right edge towards the title. */
  topRight?: readonly ReactNode[]
  bottomRight?: readonly ReactNode[]
  workspace?: boolean
  muted?: boolean
  endBadge?: ReactNode
  notice?: string
  onOpen: () => void
  selection?: LineCheck
  completion?: LineCheck
}

function lineCheck(control?: LineCheck, muted?: boolean) {
  return control && (
    <div className="flex w-control-md shrink-0 justify-center">
      <CheckboxControl appearance={{ ...defaultAppearance, variant: 'none', dark: control.dark }} label={control.label}
        checked={control.checked} pending={control.pending} indicator={control.cancelled ? 'cross' : undefined}
        checkedTone={muted || control.cancelled ? 'neutral' : undefined} disabled={control.disabled} onCheckedChange={control.onChange}>{false}</CheckboxControl>
    </div>
  )
}

function rightFields(fields?: readonly ReactNode[]) {
  if (!fields?.length) return null
  // Keep the DOM in reading order. Give the outermost field first claim on
  // the available space, but reserve most of a narrow line for the title.
  const [edge, inner] = fields
  return <div className="ms-auto flex min-w-0 max-w-2/5 shrink-0 items-center justify-end gap-3 overflow-x-clip text-end tabular-nums @md/line:max-w-1/2">
    <span className="min-w-0 truncate empty:hidden">{inner}</span>
    <span className="max-w-full shrink-0 truncate empty:hidden">{edge}</span>
  </div>
}

export function RecordLine({ layout, title, reference, icon, branch, detail, status, person, date, amount,
  tags, topRight, bottomRight, workspace, muted, endBadge, notice, onOpen, selection, completion }: LineProps) {
  const name = (
    <Hint onlyOverflow content={title} trigger={
      <Button type="button" data-record-title="" className={`min-w-0 cursor-pointer truncate text-start font-medium ${muted ? 'text-muted' : 'text-role-primary'}
        ${completion?.checked && !completion.cancelled ? 'line-through' : 'no-underline'}`}
        onClick={onOpen}>{title}</Button>
    } />
  )
  const checkbox = lineCheck(selection)
  // Align the branch button's leading icon slot with the checkbox glyph.
  const branchInset = 'ps-[calc((var(--spacing-control-md)-var(--spacing-icon-sm))/2)]'
  if (workspace) {
    return <div data-muted-line={muted || undefined} className="@container/line min-w-0 flex-1">
      <div className="flex min-w-0 items-center gap-1.5 @sm/line:gap-[13px]">
        {checkbox}{lineCheck(completion, muted)}
        {name}
        {date && <div className="ms-auto min-w-0 max-w-2/5 shrink-0 @md/line:max-w-1/2">{date}</div>}
      </div>
      {(branch || tags || status) && <div className={`mt-px flex min-w-0 items-center gap-1.5 text-muted ${completion || (selection && branch) ? branchInset : ''} ${completion ? '[&_[data-branch-arrow]]:-translate-x-1' : ''}`}>
        {branch}
        {tags}
        {status && <div className="ms-auto min-w-0 max-w-2/5 shrink-0">{status}</div>}
      </div>}
      {notice && <span className="block truncate text-xs font-semibold">{notice}</span>}
    </div>
  }
  const fixedFields = reference !== undefined || detail !== undefined || person !== undefined || date !== undefined || amount !== undefined
  const lower = (selection || completion) && branch
    ? 'col-span-2 ' + branchInset
    : selection || completion ? 'col-start-2' : ''
  if (!fixedFields || tags !== undefined || topRight || bottomRight || completion) {
    const controls = selection || completion
    return (
      <div className={`@container/line grid min-w-0 flex-1 items-center gap-1 whitespace-nowrap ${controls ? 'grid-cols-[auto_minmax(0,1fr)]' : 'grid-cols-1'}`}>
        {controls && <div className="flex gap-1">{checkbox}{lineCheck(completion, muted)}</div>}
        <div className="flex h-control-md min-w-0 items-center gap-2">
          {layout === 'singleLine' && branch}
          {icon && <span className="hidden shrink-0 text-muted @md/line:inline-flex">{icon}</span>}
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              {name}
              {status && <span className="max-w-1/3 shrink-0 truncate">{status}</span>}
            </div>
            {rightFields(topRight)}
          </div>
        </div>
        {layout === 'twoLines' && <div className={`flex h-[1lh] min-w-0 items-center gap-2 text-muted
          [&_.tag-frame]:max-h-control-2xs [&>div]:max-h-control-2xs [&>div]:overflow-hidden ${textClasses('small')} ${lower}`}>
          {branch}
          <div className="flex min-w-0 flex-1 items-center gap-1">{tags}</div>
          {rightFields(bottomRight)}
        </div>}
      </div>
    )
  }
  if (layout === 'twoLines') return (
    <div className={`grid min-w-0 flex-1 items-center gap-1 ${selection ? 'grid-cols-[auto_minmax(0,1fr)]' : 'grid-cols-1'}`}>
      {checkbox}
      <div className="flex items-center gap-2">
        {icon && <span className="hidden shrink-0 text-muted sm:inline-flex">{icon}</span>}
        {name}
        <span className="max-w-1/4 shrink-0 sm:max-w-none">{status}</span>
        <span className="ms-auto shrink-0 font-semibold tabular-nums">{amount}</span>
      </div>
      <div className={`flex min-w-0 items-center gap-2 text-muted ${textClasses('small')} ${lower}`}>
        {branch}
        <span className="hidden shrink-0 tabular-nums sm:inline">{reference}</span>
        <span className="truncate">{detail}</span>
        {person && <>
          {detail && <span aria-hidden>·</span>}
          <span className="min-w-0 truncate">{person}</span>
        </>}
        <span className="ms-auto shrink-0 tabular-nums">{date}</span>
      </div>
    </div>
  )
  return (
    <>
      {checkbox}
      <div className="flex min-w-5xl flex-1 items-center gap-4">
        {branch !== undefined && <span className="inline-flex min-w-14 shrink-0">{branch}</span>}
        <span className="w-16 shrink-0 text-muted tabular-nums">{reference}</span>
        <div className="flex min-w-0 flex-1">{name}</div>
        <span className="w-44 truncate">{detail}</span>
        <span className="w-36">{status}</span>
        <span className="flex w-44">{person}</span>
        <span className="w-20 tabular-nums">{date}</span>
        <span className="w-24 text-end tabular-nums">{amount}</span>
      </div>
    </>
  )
}
