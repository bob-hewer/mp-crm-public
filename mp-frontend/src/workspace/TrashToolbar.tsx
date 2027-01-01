import { FieldHelp } from '../ui/FieldActions'
import type { ReactNode } from 'react'
import { LocalSearch } from '../ui/shell/ShellSearch'
import { useLabels } from './runtime'

// Trash works only with deleted records. Global suggestions would lead to
// active records and bypass the recovery commands shown in this view.
export function TrashToolbar({ dark, value, onSearch, children }: {
  dark: boolean
  value: string
  onSearch: (value: string) => void
  children?: ReactNode
}) {
  const { t, i18n } = useLabels(dark)
  return <header className="flex min-h-(--shell-tab-height) shrink-0 items-center justify-end gap-1 py-1
    [&>button]:shrink-0 @max-[36rem]:has-[[data-shell=search]]:[&>h2]:hidden @max-[16rem]:flex-wrap">
    <h2 className="flex min-w-0 me-auto items-center gap-1 font-semibold">
      <span className="truncate">{t('trash')}</span>
      <FieldHelp description={t('retention')} focusable />
    </h2>
    <LocalSearch dark={dark} locale={i18n.locale === 'ru' ? 'ru' : 'en'} value={value} onSearch={onSearch} />
    {children}
  </header>
}
