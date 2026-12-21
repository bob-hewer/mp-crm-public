import { IconFilter, IconSearch } from '@tabler/icons-react'
import { useId, type ReactNode, type Ref } from 'react'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { ControlGroup } from '../ui/ControlGroup'
import { LocalSearch } from '../ui/shell/ShellSearch'
import { useLabels } from './runtime'

type Props = {
  dark: boolean
  calendarRef?: Ref<HTMLDivElement>
  children?: ReactNode
  query?: {
    key: string
    filtered: boolean
    open?: () => void
    search: string
    onSearch: (value: string) => void
  }
}

export function ViewQueryToolbar({ dark, calendarRef, children, query }: Props) {
  const { t, i18n } = useLabels(dark)
  const description = useId()
  const appearance = dialogSecondary(dark, 'sm')
  return <div data-shell="filters" className="flex min-w-0 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 bg-(--shell-tab-bg) px-[min(var(--shell-tab-gutter,10px),6cqw)] py-1">
    <div className="min-w-0 max-w-full [--shell-search-width:16rem]">
      <ControlGroup label={t('filtersAndSearch')} appearance={appearance} growIndex={1}>
        <ButtonControl label={t('filters')} leading={<IconFilter />} appearance={appearance}
          aria-describedby={query?.filtered ? description : undefined} disabled={!!query && !query.open} onClick={query?.open} />
        {query ? <LocalSearch key={query.key} dark={dark} locale={i18n.locale === 'ru' ? 'ru' : 'en'}
          value={query.search} onSearch={query.onSearch} /> :
          <ButtonControl label={t('search')} iconOnly leading={<IconSearch />} appearance={appearance} />}
      </ControlGroup>
      {query?.filtered && <span hidden id={description}>{t('filterActive')}</span>}
    </div>
    {children}
    {calendarRef && <div ref={calendarRef} data-calendar-toolbar=""
      className="ms-auto flex min-w-[min(35rem,100%)] flex-1 items-center" />}
  </div>
}
