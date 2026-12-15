import { Button } from '@base-ui/react/button'
import type { ReactNode } from 'react'
import { Hint } from '../Hint'
import { CheckboxControl } from '../ValueControls'
import { defaultAppearance } from '../control-appearance'
import { textClasses } from '../typography'

export const lineLayouts = ['singleLine', 'twoLines'] as const
export type LineLayout = typeof lineLayouts[number]

type LineProps = {
  layout: LineLayout
  title: string
  reference: ReactNode
  icon?: ReactNode
  branch?: ReactNode
  detail: ReactNode
  status: ReactNode
  person: ReactNode
  date: ReactNode
  amount: ReactNode
  onOpen: () => void
  selection?: { dark: boolean; label: string; checked: boolean; disabled?: boolean; onChange: (checked: boolean) => void }
}

export function RecordLine({ layout, title, reference, icon, branch, detail, status, person, date, amount, onOpen, selection }: LineProps) {
  const name = (
    <Hint onlyOverflow content={title} trigger={
      <Button type="button" data-record-title="" className="min-w-0 cursor-pointer truncate text-start font-semibold hover:text-record-link hover:underline"
        onClick={onOpen}>{title}</Button>
    } />
  )
  const checkbox = selection && (
    <div className="flex w-control-md shrink-0 justify-center">
      <CheckboxControl appearance={{ ...defaultAppearance, variant: 'none', dark: selection.dark }} label={selection.label}
        checked={selection.checked} disabled={selection.disabled} onCheckedChange={selection.onChange}>{false}</CheckboxControl>
    </div>
  )
  if (layout === 'twoLines') return (
    <div className={`grid min-w-0 flex-1 items-center gap-1 ${selection ? 'grid-cols-[auto_minmax(0,1fr)]' : 'grid-cols-1'}`}>
      {checkbox}
      <div className="flex items-center gap-2">
        {icon && <span className="hidden shrink-0 text-muted sm:inline-flex">{icon}</span>}
        {name}
        <span className="max-w-1/4 shrink-0 sm:max-w-none">{status}</span>
        <span className="ms-auto shrink-0 font-semibold tabular-nums">{amount}</span>
      </div>
      <div className={`flex min-w-0 items-center gap-2 text-muted ${textClasses('small')} ${selection
        ? branch ? 'col-span-2 ps-[calc((var(--spacing-control-md)-var(--spacing-icon-2xs))/2)]' : 'col-start-2' : ''}`}>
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
