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
  endBadge?: ReactNode
  notice?: string
  onOpen: () => void
  selection?: LineCheck
  completion?: LineCheck
}

function lineCheck(control?: LineCheck) {
  return control && (
    <div className="flex w-control-md shrink-0 justify-center">
      <CheckboxControl appearance={{ ...defaultAppearance, variant: 'none', dark: control.dark }} label={control.label}
        checked={control.checked} pending={control.pending} indicator={control.cancelled ? 'cross' : undefined}
        checkedTone={control.cancelled ? 'neutral' : undefined} disabled={control.disabled} onCheckedChange={control.onChange}>{false}</CheckboxControl>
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
  tags, topRight, bottomRight, workspace, endBadge, notice, onOpen, selection, completion }: LineProps) {
  const name = (
    <Hint onlyOverflow content={title} trigger={
      <Button type="button" data-record-title="" className={`min-w-0 cursor-pointer truncate text-start font-medium text-role-primary
        ${completion?.checked && !completion.cancelled ? 'line-through' : 'no-underline'}`}
        onClick={onOpen}>{title}</Button>
    } />
  )
  const checkbox = lineCheck(selection)
  if (workspace) {
    const belowChecks = layout === 'twoLines' && branch && completion && !icon
    const second = layout === 'twoLines' && (branch || detail || tags)
    const twoRows = second || bottomRight?.some(Boolean)
    // Stored pairs count from the right, behind the optional trailing badge.
    const pairs = [1, 0].filter(i => i < Math.max(topRight?.length ?? 0, bottomRight?.length ?? 0))
    return <div className="@container/line min-w-0 flex-1">
      <div className="flex flex-col gap-2 @min-[640px]/line:flex-row @min-[640px]/line:items-center @min-[640px]/line:gap-[13px]">
        {/* Indent inside the first column so depth, controls and images never resize its neighbours. */}
        <div className="min-w-0 @min-[640px]/line:flex-[1.5]">
          <div className="flex min-w-0 items-center gap-[13px] ps-[min(30%,calc(var(--depth,0)*var(--tree-indent,0px)))]">
            {belowChecks ? <div className="flex shrink-0 gap-[13px] self-start">
              {checkbox}{lineCheck(completion)}
            </div> : <>{checkbox}{lineCheck(completion)}</>}
            {icon}
            <div className="min-w-0 flex-1">
              <div className="flex min-h-control-xs items-center gap-2">
                {layout === 'singleLine' && branch}
                {name}
                {status && <span className="inline-flex max-w-2/5 shrink-0">{status}</span>}
              </div>
              {twoRows && <div className={`mt-px min-h-control-2xs items-center gap-1.5 text-muted
                [&_.tag-frame]:max-h-control-2xs ${second ? 'flex' : 'hidden @min-[640px]/line:flex'}`}>
                {/* Start the disclosure under the completion glyph without widening the checkbox column. */}
                {belowChecks ? <span className="inline-flex ms-[calc(-13px-(var(--spacing-control-md)+var(--spacing-icon-sm))/2)]">{branch}</span> : branch}
                {detail}{tags}
              </div>}
              {notice && <span className="block truncate text-xs font-semibold">{notice}</span>}
            </div>
          </div>
        </div>
        {!!pairs.length && <div className="grid min-w-0 gap-y-1 @min-[640px]/line:contents">
          {pairs.map(i => <div key={i} className={`grid min-w-0 flex-1 items-center gap-x-[13px] gap-y-px
            ${!topRight?.[i] && !bottomRight?.[i] ? 'hidden @min-[640px]/line:grid' : ''}
            @min-[300px]/line:grid-cols-2 @min-[640px]/line:grid-cols-1
            ${twoRows ? '@min-[640px]/line:grid-rows-[var(--spacing-control-xs)_var(--spacing-control-2xs)]' : ''}`}>
            {topRight?.[i] || <span aria-hidden className="hidden @min-[640px]/line:block" />}
            {bottomRight?.[i]}
          </div>)}
        </div>}
        {endBadge !== undefined && <span className="inline-flex max-w-full self-start empty:hidden
          @min-[640px]/line:w-1/8 @min-[640px]/line:justify-end @min-[640px]/line:self-center @min-[640px]/line:empty:inline-flex">{endBadge}</span>}
      </div>
    </div>
  }
  const fixedFields = reference !== undefined || detail !== undefined || person !== undefined || date !== undefined || amount !== undefined
  // Align the branch button's leading icon slot with the checkbox glyph.
  const lower = (selection || completion) && branch
    ? 'col-span-2 ps-[calc((var(--spacing-control-md)-var(--spacing-icon-sm))/2)]'
    : selection || completion ? 'col-start-2' : ''
  if (!fixedFields || tags !== undefined || topRight || bottomRight || completion) {
    const controls = selection || completion
    return (
      <div className={`@container/line grid min-w-0 flex-1 items-center gap-1 whitespace-nowrap ${controls ? 'grid-cols-[auto_minmax(0,1fr)]' : 'grid-cols-1'}`}>
        {controls && <div className="flex gap-1">{checkbox}{lineCheck(completion)}</div>}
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
