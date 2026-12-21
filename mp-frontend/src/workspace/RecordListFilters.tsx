import { IconPlus, IconSearch, IconSend, IconStar, IconStarFilled, IconTrash, IconX } from '@tabler/icons-react'
import { useState } from 'react'
import { createPortal } from 'react-dom'
import { request } from '../records'
import { ButtonControl, dialogSecondary, InputControl } from '../ui/ActionControls'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { Modal } from '../ui/Modal'
import { Choice, TextEntry } from './BuilderFields'
import { FilterPanel } from './Filter'
import { combineFilter, fits, type group, type Preset } from './filter-model'
import { view, type Saved, type Views } from './saved-views'
import { RecordViewShare } from './RecordViewShare'
import { type Screen, useLabels } from './runtime'

export type SmartFilterWrite = {
  id?: string; version?: number; name: string; scope: Saved['scope']; filter: object; replaceFilter?: boolean
}

export async function saveSmartFilter(path: string, csrfToken: string, { id, ...body }: SmartFilterWrite) {
  return view.parse(await request(id ? path + '/' + id : path, {
    method: id ? 'PUT' : 'POST', csrfToken, body: { ...body, smartFilter: true },
  }))
}

export function adjustViews(path: string, csrfToken: string, change: { remove: Saved } | { preferences: Views['preferences'] }) {
  if ('remove' in change) {
    const { id, version } = change.remove
    return request(path + '/' + id + '?version=' + version, { method: 'DELETE', csrfToken })
  }
  return request(path + '/preferences', { method: 'PUT', csrfToken, body: change.preferences })
}

export function toggleFavorite(preferences: Views['preferences'], id: string) {
  const { favorites } = preferences
  return { ...preferences, favorites: favorites.includes(id) ? favorites.filter(key => key !== id) : [...favorites, id] }
}

type TabFilter = {
  source?: Saved; filterId?: string; required: boolean
  save: (filter?: object) => void; select: (id: string | null) => void
}

type Props = Screen & {
  items: Saved[]; favorites: string[]; personal: boolean; shared: boolean
  path: string; busy: boolean; error: unknown; close: () => void; reload: () => Promise<unknown>
  favorite: (id: string) => void
  remove: (item: Saved, done: () => void) => void
  save: (value: SmartFilterWrite, done: (saved: Saved) => void) => void
  value?: object; active: Preset[]; baseFilter?: object; tab?: TabFilter
  apply: (filter?: object, quick?: Preset[]) => void
}

type Edit = {
  source?: Saved; name: string; scope: Saved['scope']; initial?: object
  conditions?: ReturnType<typeof group>
}

export function SmartFilters(props: Props) {
  const { dark, busy, error, close, personal, shared, favorite, remove, items, favorites, tab, active, value, apply } = props
  const { t, action, input, primary, problem, i18n } = useLabels(dark)
  const title = t(tab ? 'viewFilter' : 'filter')
  const builtin = tab && !tab.source
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null)
  const [footer, setFooter] = useState<HTMLDivElement | null>(null)
  const [search, find] = useState('')
  const visible = items.filter(item => item.name.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()))
  const [version] = useState(tab?.source?.version)
  const outdated = version !== tab?.source?.version
  const [selected, select] = useState(tab?.filterId ?? '')
  // Retain unfinished rows, even those which cannot be encoded as predicates
  // yet. Only the open preset needs to mount its field and relation editors.
  const [drafts, setDrafts] = useState<Record<string, Edit>>({})
  const [deleting, confirm] = useState<Saved>()
  const [sharing, share] = useState<Saved>()
  const item = items.find(row => row.id === selected)
  const edit = drafts[selected] ?? (item && { source: item, name: item.name, scope: item.scope, initial: item.filter })
  const source = edit?.source
  const stale = source && source.version !== item?.version
  const writable = !source || source.smartFilter && item?.editable && (source.scope === 'personal' ? personal : shared)
  const canCreate = personal || shared
  const dirty = !!edit && (!source || edit.conditions || edit.name !== source.name)
  const disabled = busy || outdated || !!stale
  const save = { ...primary, size: 'md' } as const
  const secondary = dialogSecondary(dark)
  function change(patch: Partial<Edit>) {
    if (edit) setDrafts(previous => ({ ...previous, [selected]: { ...edit, ...patch } }))
  }
  function create(initial?: object) {
    if (initial || !drafts.new) setDrafts(previous => ({ ...previous,
      new: { name: '', scope: personal ? 'personal' : 'shared', initial } }))
    find('')
    select('new')
  }
  function finish(saved?: Saved) {
    setDrafts(previous => {
      const next = { ...previous }
      delete next[selected]
      return next
    })
    find('')
    select(saved?.id ?? '')
  }
  function row(id: string, name: string) {
    const current = selected === id
    return <ButtonControl label={name} title={name} aria-pressed={current} disabled={busy} onClick={() => select(id)}
      appearance={{ ...action, size: 'md' }}
      className="min-w-0 flex-1 shrink! justify-start! overflow-hidden" />
  }
  function section(scope: Saved['scope']) {
    return <div className="grid min-w-0 gap-1">
      <h3 className="flex items-center gap-2 text-sm text-muted after:h-px after:flex-1 after:bg-divider">
        {t(scope === 'shared' ? 'sharedFilters' : 'myFilters')}
      </h3>
      {visible.filter(item => item.scope === scope).map(item => {
        const starred = favorites.includes(item.id)
        return <div key={item.id} className={'flex min-w-0 items-center rounded ' + (selected === item.id ? 'bg-accent/10' : '')}>
          <ButtonControl label={t(starred ? 'unstarFilter' : 'starFilter') + ' · ' + item.name}
            aria-pressed={starred} appearance={{ ...action, tone: starred ? 'accent' : 'content' }} iconOnly
            leading={starred ? <IconStarFilled /> : <IconStar />} disabled={!personal || busy}
            onClick={() => favorite(item.id)} />
          {row(item.id, item.name)}
        </div>
      })}
    </div>
  }
  const picked = source?.filter && { id: source.id, version: source.version, name: source.name, filter: source.filter }
  const next = picked && !active.some(item => item.id === picked.id) && picked.filter !== props.baseFilter ? [...active, picked] : active
  const combined = combineFilter(value, next, props.baseFilter)
  const canApply = !disabled && picked && !dirty && (tab || !combined || fits(combined))
  function applySaved() {
    if (!picked) return
    if (!tab) apply(value, next)
    else if (tab.source) tab.save(picked.filter)
    else tab.select(picked.id)
  }
  const clear = !tab?.required && <ButtonControl label={t('clear')} appearance={secondary} disabled={disabled}
    onClick={() => !tab ? apply() : tab.source ? tab.save() : tab.select(null)} />
  return <Modal open onClose={close} title={title}>
    <FieldSet usage="admin" locale={i18n.locale}>
      <div className="flex max-h-[92dvh] w-[min(1260px,98vw)] min-w-0 max-w-full flex-col gap-3 p-3">
        <div className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-divider lg:min-h-[min(380px,65dvh)] lg:flex-row">
          <section aria-label={t('smartFilters')} className="flex max-h-[28dvh] min-w-0 shrink-0 flex-col gap-2 overflow-auto
            border-b border-divider p-3 lg:max-h-[77dvh] lg:w-[320px] lg:border-r lg:border-b-0">
            <div className="flex flex-wrap items-center justify-between gap-1">
              <h2 className="text-sm text-muted">{t('filters')}</h2>
              {canCreate && <ButtonControl label={t('addSmartFilter')} leading={<IconPlus />} appearance={{ ...action, tone: 'accent' }}
                disabled={busy} onClick={() => create()} />}
            </div>
            <InputControl label={t('filterSearch')} appearance={input} value={search} onValueChange={find}
              trailing={<IconSearch />} placeholder={t('filterSearch')} />
            <div className={'flex rounded pl-6 ' + (!selected ? 'bg-accent/10' : '')}>{row('', t(builtin ? 'noFilter' : 'currentFilter'))}</div>
            {section('shared')}
            {section('personal')}
            {!visible.length && <span className="text-sm text-muted">{t(items.length ? 'noFilterMatches' : 'noSmartFilters')}</span>}
          </section>
          <div className="flex min-h-0 min-w-0 flex-auto flex-col gap-3 overflow-auto p-3 lg:flex-1">
            <div className="flex items-center gap-2">
              <h2 className="font-semibold">{title}</h2>
              <div className="ms-auto" ref={setToolbar} />
              <ButtonControl label={t('close')} appearance={{ ...action, variant: 'ghost' }} iconOnly leading={<IconX />} onClick={close} />
            </div>
            {tab && <p className="text-sm text-muted">{t('viewFilterHint')}</p>}
            {!!error && <Alert tone="error" dark={dark} title={problem(error)} />}
            {(outdated || stale) && <Alert tone="warning" dark={dark} title={t('conflict')} />}
            {builtin ? !edit && selected && <Alert tone="warning" dark={dark} title={t('missingViewFilter')} /> :
              <div hidden={!!edit} className={edit ? 'hidden' : 'flex min-h-0 flex-col gap-3'}>
                <FilterPanel {...props} footer={edit ? undefined : footer} value={tab ? tab.source?.filter : value} active={tab ? [] : active}
                  baseFilter={tab ? undefined : props.baseFilter} onClose={close} onApply={apply}
                  tools={filter => !edit && toolbar && canCreate && createPortal(
                    <ButtonControl label={t('saveFilterAs')} appearance={secondary} disabled={!filter}
                      onClick={() => filter && create(filter)} />, toolbar)}
                  actions={tab ? filter => <>
                    {clear}
                    <ButtonControl label={t('apply')} appearance={save} disabled={disabled || !filter} onClick={() => tab.save(filter)} />
                  </> : undefined} />
              </div>}
            {edit && <>
              <div className="flex flex-wrap items-end gap-2">
                <div className="w-[320px] max-w-full">
                  <TextEntry dark={dark} label={t('filterName')} value={edit.name} disabled={!writable || disabled}
                    change={name => change({ name })} />
                </div>
                {!source && personal && shared && <div className="w-40 max-w-full">
                  <Choice dark={dark} label={t('visibility')} items={['personal', 'shared']} value={edit.scope} disabled={busy}
                    display={key => t(key + 'View')} change={key => change({ scope: key === 'shared' ? 'shared' : 'personal' })} />
                </div>}
                {source && writable && <>
                  {source.scope === 'personal' && <ButtonControl label={t('sendCopy') + ' · ' + source.name} appearance={secondary}
                    iconOnly leading={<IconSend />} disabled={disabled} onClick={() => share(source)} />}
                  <ButtonControl label={t('deleteFilter') + ' · ' + source.name} appearance={{ ...secondary, tone: 'danger' }}
                    iconOnly leading={<IconTrash />} disabled={disabled} onClick={() => confirm(source)} />
                </>}
              </div>
              {edit.scope === 'shared' && writable && <p className="text-sm text-muted">{t('sharedFilterHint')}</p>}
              <FilterPanel key={selected + ':' + source?.version} {...props} footer={footer} value={edit.initial} active={[]}
                initialDraft={edit.conditions} onEdit={conditions => change({ conditions })} readOnly={!writable || disabled}
                baseFilter={undefined} onClose={close} onApply={apply}
                tools={filter => writable && toolbar && createPortal(
                  <ButtonControl label={t('saveFilter')} appearance={secondary}
                    disabled={disabled || !filter || !dirty || !edit.name.trim() || Array.from(edit.name.trim()).length > 128}
                    onClick={() => filter && props.save({ id: source?.id, version: source?.version, name: edit.name.trim(),
                      scope: edit.scope, filter, replaceFilter: source?.replaceFilter }, finish)} />, toolbar)}
                actions={() => <>
                  {clear}
                  <ButtonControl label={t('apply')} appearance={save}
                    disabled={!canApply} onClick={applySaved} />
                </>} />
            </>}
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap justify-end gap-2" ref={setFooter}>
          {builtin && !edit && <>
            {selected && clear}
            <ButtonControl label={t('apply')} appearance={save} disabled={busy || !!selected} onClick={() => tab.select(null)} />
          </>}
        </div>
        {sharing && <RecordViewShare {...props} source={sharing} close={() => share(undefined)} />}
        {deleting && <MessageDialog open dark={dark} tone="error" size="md" title={t('deleteFilter')} description={deleting.name}
          cancelLabel={t('cancel')} onClose={() => confirm(undefined)} confirm={{ label: t('deleteFilter'), onClick: () => {
            confirm(undefined)
            remove(deleting, () => finish())
          } }} />}
      </div>
    </FieldSet>
  </Modal>
}
