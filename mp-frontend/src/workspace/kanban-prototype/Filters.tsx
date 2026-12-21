import { Popover } from '@base-ui/react/popover'
import { IconCheck, IconFilter, IconStar, IconStarFilled } from '@tabler/icons-react'
import { useContext, useState } from 'react'
import { ButtonControl, dialogSecondary } from '../../ui/ActionControls'
import { ControlGroup, GroupSegment } from '../../ui/ControlGroup'
import { CrmField } from '../../ui/CrmField'
import { MultiChoiceControl } from '../../ui/MultiChoiceControl'
import { Tag } from '../../ui/Tag'
import { CheckboxControl } from '../../ui/ValueControls'
import { ControlPortalContext, popupSurface } from '../../ui/control-portal'
import { LocalSearch } from '../../ui/shell/ShellSearch'
import type { Row } from './Cards'
import { t } from './model'

export type Query = { search: string; filters: string[] }
type Selection = { query: Query; update: (query: Query) => void }

const presets = [
  { id: 'mine', label: t('Мои'), test: (row: Row) => row.owner === 'Анна Орлова' },
  { id: 'high', label: t('Высокий приоритет'), test: (row: Row) => row.priority === 'high' },
  { id: 'undated', label: t('Без срока'), test: (row: Row) => !row.date },
  { id: 'tagged', label: t('С тегами'), test: (row: Row) => row.tags.length > 0 },
]
const action = dialogSecondary(false, 'sm')
const ghost = { ...action, variant: 'ghost' } as const

export function matches(row: Row, query: Query): boolean {
  const search = query.search.trim().toLowerCase()
  return (!search || [row.title, row.owner, ...row.tags].some(value => value.toLowerCase().includes(search)))
    && query.filters.every(id => presets.find(item => item.id === id)?.test(row))
}

function toggle(ids: string[], id: string) {
  return ids.includes(id) ? ids.filter(key => key !== id) : [...ids, id]
}

function Conditions({ filters, change, favorites, star }: {
  filters: string[]; change: (ids: string[]) => void; favorites?: string[]; star?: (id: string) => void
}) {
  return presets.map(({ id, label }) => {
    const favorite = favorites?.includes(id)
    const title = (favorite ? t('Убрать из избранного') : t('Добавить в избранное')) + ' · ' + label
    return <div key={id} className="flex items-center justify-between gap-3">
      <CheckboxControl label={label} appearance={action} checked={filters.includes(id)}
        onCheckedChange={() => change(toggle(filters, id))} />
      {star && <ButtonControl label={title} title={title} iconOnly aria-pressed={favorite}
        appearance={favorite ? { ...ghost, tone: 'accent' } : ghost}
        leading={favorite ? <IconStarFilled /> : <IconStar />} onClick={() => star(id)} />}
    </div>
  })
}

export function Filters({ query, update, base, configure, calendar, toolbarRef }: Selection & {
  base: string[]; configure: () => void; calendar: boolean; toolbarRef: (node: HTMLDivElement | null) => void
}) {
  const portal = useContext(ControlPortalContext)
  const [favorites, setFavorites] = useState(['mine', 'high', 'undated'])
  const change = (filters: string[]) => update({ ...query, filters })
  const visible = presets.filter(item => favorites.includes(item.id) && !base.includes(item.id) || query.filters.includes(item.id))
  return <div className="flex min-w-0 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 bg-(--shell-tab-bg) px-[min(var(--shell-tab-gutter,10px),6cqw)] py-1">
    <div className="min-w-0 max-w-full [--shell-search-width:16rem]">
      <ControlGroup label={t('Фильтры и поиск')} appearance={action} growIndex={1}>
        <Popover.Root>
          <Popover.Trigger render={<ButtonControl label={t('Фильтры')} leading={<IconFilter />} appearance={action} />} />
          <Popover.Portal container={portal}>
            <Popover.Positioner align="start" sideOffset={4} collisionPadding={8} className="z-30">
              <Popover.Popup aria-label={t('Фильтры')}
                className={popupSurface + ' max-h-(--available-height) w-64 max-w-(--available-width) overflow-auto rounded-lg p-2'}>
                <GroupSegment value={null}>
                  <Conditions filters={query.filters} change={change} favorites={favorites}
                    star={id => setFavorites(previous => toggle(previous, id))} />
                  <div className="mt-1 flex justify-end border-t border-divider pt-1">
                    <ButtonControl label={t('Снять фильтры')} appearance={ghost} disabled={!query.filters.length}
                      onClick={() => change([])} />
                  </div>
                </GroupSegment>
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
        <LocalSearch dark={false} locale="ru" value={query.search} onSearch={search => update({ ...query, search })} />
      </ControlGroup>
    </div>
    {base.length > 0 && <Tag shape="pill" leading={<IconFilter />} onClick={configure}
      label={presets.filter(item => base.includes(item.id)).map(item => item.label).join(', ')}
      appearance={{ dark: false, border: action.border, variant: 'subtle', tone: 'accent' }} />}
    {visible.length > 0 && <div role="group" aria-label={t('Быстрые фильтры')} className="flex flex-wrap items-center gap-1">
      {visible.map(({ id, label }) => {
        const active = query.filters.includes(id)
        return <Tag key={id} shape="pill" label={label} pressed={active} leading={active && <IconCheck />}
          appearance={{ dark: false, border: action.border, variant: 'soft', tone: active ? 'accent' : 'content' }}
          onClick={() => change(toggle(query.filters, id))} />
      })}
    </div>}
    {calendar && <div ref={toolbarRef} data-calendar-toolbar="" className="ms-auto flex min-w-[min(35rem,100%)] flex-1 items-center" />}
  </div>
}

export function ViewFilter({ base, save }: { base: string[]; save: (value: string[]) => void }) {
  return <CrmField label={t('Фильтр представления')} dark={false} standalone fieldType="multi_enum" widthUnits="full">
    {control => <MultiChoiceControl {...control} width="full" items={presets.map(option => option.id)}
      itemLabels={Object.fromEntries(presets.map(option => [option.id, option.label]))}
      value={base} placeholder={base.length ? undefined : t('Все записи')} emptyLabel={t('Нет вариантов')} removeLabel={t('Убрать')}
      onValueChange={save} />}
  </CrmField>
}
