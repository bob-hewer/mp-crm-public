import { IconCheck, IconPlus, IconTrash } from '@tabler/icons-react'
import { useState, type ReactNode } from 'react'
import { ButtonControl, InputControl } from '../ActionControls'
import { SelectControl } from '../ChoiceControls'
import { CrmField } from '../CrmField'
import { Modal } from '../Modal'
import { lineLayouts } from '../records/RecordLine'
import { CheckboxControl, SwitchControl } from '../ValueControls'
import { Hint } from '../Hint'
import { defaultAppearance } from '../control-appearance'
import { FieldSet } from '../field-presentation'
import type { ShellContext } from './ShellChrome'
import { details, searchLabels, type ObjectKey } from './search-data'
import { sectionOf } from './shell-labels'
import { administrator, changeKind, groupKeys, previewUsers, viewKinds, type PreviewUser, type ShellView } from './shell-views'

type DialogProps = {
  context: ShellContext
  onClose: () => void
}

type FormProps = DialogProps & {
  title: string
  submit: 'create' | 'save' | 'saveCopy'
  onSubmit: () => void
  onRemove?: () => void
  children: ReactNode
}

function ShellForm({ context: { t, dark, locale }, title, submit, onSubmit, onClose, onRemove, children }: FormProps) {
  const [confirm, setConfirm] = useState(false)
  const { border, radius } = defaultAppearance
  const action = { dark, border, radius }
  return (
    <Modal open onClose={onClose} title={title}>
      <FieldSet usage="admin" locale={locale}>
        <form className="grid w-96 max-w-full gap-3 p-3" noValidate onSubmit={event => {
          event.preventDefault()
          if (!confirm) onSubmit()
        }}>
          <div aria-hidden className="text-base font-semibold">{title}</div>
          {children}
          <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-divider pt-3">
            {onRemove && (
              <Hint content={confirm ? undefined : t('removeView')} trigger={
                <ButtonControl label={t(confirm ? 'confirmRemove' : 'removeView')} leading={<IconTrash />}
                  className="me-auto" iconOnly={!confirm} appearance={{ ...action, variant: confirm ? 'soft' : 'ghost', tone: 'content' }}
                  onClick={() => confirm ? onRemove() : setConfirm(true)} />
              } />
            )}
            <ButtonControl label={t('cancel')} appearance={{ ...action, variant: 'ghost', tone: 'content' }}
              onClick={() => confirm ? setConfirm(false) : onClose()} />
            {!confirm && <ButtonControl type="submit" label={t(submit)} leading={submit === 'create' ? <IconPlus /> : <IconCheck />}
              appearance={{ ...action, variant: 'solid', tone: 'accent' }} />}
          </footer>
        </form>
      </FieldSet>
    </Modal>
  )
}

type Entry<T> = {
  context: ShellContext
  label: string
  value: T
  change: (value: T) => void
}

function nameIssue(value: string) {
  if (!value.trim()) return 'requiredName'
  if (Array.from(value.trim()).length > 128) return 'longName'
}

function TextEntry({ context, label, value, change, name, submitted }: Entry<string> & {
  name?: boolean
  submitted?: boolean
}) {
  const { t, dark } = context
  const issue = name && submitted ? nameIssue(value) : undefined
  return (
    <CrmField standalone dark={dark} widthUnits="full" fieldType="text" label={label}
      required={name} issue={issue && t(issue)}>
      {control => <InputControl {...control} autoFocus={name} value={value}
        clear={{ label: t('clear'), onClear: () => change('') }} onValueChange={change} />}
    </CrmField>
  )
}

function Choice<T extends string>({ context, label, value, change, options, display }: Entry<T> & {
  options: readonly T[]
  display: (option: T) => string
}) {
  return (
    <CrmField standalone dark={context.dark} widthUnits="full" fieldType="enum" label={label}>
      {control => <SelectControl {...control} appearance={{ ...control.appearance, fontSize: 'sm' }} width="full" items={options} value={value} emptyLabel={label}
        itemLabels={Object.fromEntries(options.map(key => [key, display(key)]))}
        onValueChange={key => {
          const selected = options.find(option => option === key)
          if (selected) change(selected)
        }} />}
    </CrmField>
  )
}

export function PreviewUserChoice({ context, value, change }: Omit<Entry<PreviewUser>, 'label'>) {
  const names = searchLabels(context.locale)
  return <Choice context={context} label={context.t('previewUser')} value={value} change={change}
    options={previewUsers} display={key => key === administrator ? names(key) + ' · ' + context.t('admin') : names(key)} />
}

export function CreateRecord({ context, object, onCreate, ...props }: DialogProps & {
  object: ObjectKey
  onCreate: (title: string, detail: string) => void
}) {
  const { t } = context
  const [title, setTitle] = useState('')
  const [detail, setDetail] = useState('')
  const [submitted, setSubmitted] = useState(false)
  return (
    <ShellForm {...props} context={context} title={t('newRecord') + ' · ' + t(object)} submit="create"
      onSubmit={() => {
        setSubmitted(true)
        if (!nameIssue(title)) onCreate(title.trim(), detail.trim())
      }}>
      <TextEntry context={context} label={t(object === 'contacts' ? 'person' : 'name')} name
        value={title} change={setTitle} submitted={submitted} />
      <TextEntry context={context} label={t(details[object])} value={detail} change={setDetail} />
    </ShellForm>
  )
}

const sortLabels = { none: 'unsorted', title: 'name', detail: 'details', stage: 'status', owner: 'owner', amount: 'amount' } as const
const groups = { none: 'ungrouped', stage: 'status', owner: 'owner' } as const
const sortKeys = ['none', 'title', 'detail', 'stage', 'owner', 'amount'] as const

export function ViewEditor({ context, initial, object, mode, onSave, onRemove, onClose }: DialogProps & {
  initial: ShellView
  object: ObjectKey
  mode: 'add' | 'edit' | 'copy'
  onSave: (view: ShellView) => void
  onRemove?: () => void
}) {
  const { t, dark } = context
  const [draft, setDraft] = useState(initial)
  const [submitted, setSubmitted] = useState(false)
  const names = searchLabels(context.locale)
  const name = draft.name ?? t(draft.kind)
  const sort = draft.sort[0]
  const toggle = { ...defaultAppearance, variant: 'none', size: 'sm', fontSize: 'sm', dark } as const
  const update = (patch: Partial<ShellView>) => setDraft(previous => ({ ...previous, ...patch }))
  const save = () => {
    setSubmitted(true)
    if (nameIssue(name)) return
    onSave({ ...draft, name: draft.name?.trim(), recipients: draft.scope === 'shared' ? [] : draft.recipients })
  }
  return (
    <ShellForm context={context} title={t(mode === 'add' ? 'addView' : 'viewSettings')}
      submit={mode === 'copy' ? 'saveCopy' : mode === 'add' ? 'create' : 'save'}
      onSubmit={save} onRemove={onRemove} onClose={onClose}>
      <TextEntry context={context} label={t('viewName')} name value={name} submitted={submitted} change={name => update({ name })} />
      <div className="grid grid-cols-2 gap-2 [&>:only-child]:col-span-2">
        <Choice context={context} label={t('viewType')} value={draft.kind} options={viewKinds} display={t}
          change={kind => setDraft(changeKind(draft, kind))} />
        {draft.kind === 'list' || draft.kind === 'kanban' ? (
          <Choice context={context} label={t('group')} value={draft.group}
            options={draft.kind === 'list' ? groupKeys : ['stage', 'owner']} display={key => t(groups[key])}
            change={group => update({ group })} />
        ) : null}
      </div>
      {draft.kind === 'list' && (
        <div className="grid gap-1">
          <Choice context={context} label={t('layout')} value={draft.layout}
            options={lineLayouts} display={t} change={layout => update({ layout })} />
          <SwitchControl appearance={toggle} label={t('hierarchy')} checked={draft.hierarchical}
            onCheckedChange={hierarchical => update({ hierarchical })} />
          {draft.hierarchical && sectionOf(object) === 'tasks' && (
            <SwitchControl appearance={toggle} label={t('showDone')} checked={draft.showDone}
              onCheckedChange={showDone => update({ showDone })} />
          )}
        </div>
      )}
      <TextEntry context={context} label={t('filter')} value={draft.filter} change={filter => update({ filter })} />
      <div className="grid grid-cols-2 gap-2 [&>:only-child]:col-span-2">
        <Choice context={context} label={t('sort')} value={sort?.field ?? 'none'}
          options={object === 'deals' ? sortKeys : ['none', 'title', 'detail']}
          display={key => t(key === 'detail' ? details[object] : key === 'title' && object === 'contacts' ? 'person' : sortLabels[key])}
          change={field => update({ sort: field === 'none' ? [] : [{ field, desc: sort?.desc ?? false }] })} />
        {sort && <Choice context={context} label={t('direction')} value={sort.desc ? 'desc' : 'asc'} options={['asc', 'desc']}
          display={t} change={direction => update({ sort: [{ ...sort, desc: direction === 'desc' }] })} />}
      </div>
      {mode === 'add' && draft.owner === administrator && (
        <Choice context={context} label={t('access')} value={draft.scope} options={['personal', 'shared']}
          display={value => t(value === 'personal' ? 'privateView' : 'sharedView')} change={scope => update({ scope })} />
      )}
      {draft.scope === 'personal' && (
        <fieldset className="min-w-0">
          <legend className="px-inset-md text-xs text-muted">{t('shareWith')}</legend>
          {previewUsers.filter(key => key !== draft.owner).map(key => (
            <CheckboxControl key={key} appearance={{ ...defaultAppearance, size: 'sm', fontSize: 'sm', variant: 'ghost', dark }}
              label={names(key)} checked={draft.recipients.includes(key)}
              onCheckedChange={checked => update({ recipients: checked
                ? [...draft.recipients, key] : draft.recipients.filter(id => id !== key) })} />
          ))}
        </fieldset>
      )}
    </ShellForm>
  )
}
