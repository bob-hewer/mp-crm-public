import { Combobox } from '@base-ui/react/combobox'
import { Menu } from '@base-ui/react/menu'
import { IconChevronRight, IconListSearch } from '@tabler/icons-react'
import { useMemo, useRef, useState, type ReactElement, type RefObject } from 'react'
import { ButtonControl } from './ActionControls'
import { ComboboxEntry, ComboboxPopup, itemClasses } from './ChoiceControls'
import { ExpressionPopup } from './ExpressionMenu'
import type { FieldControl } from './CrmField'
import { substitutionOptions, type ExpressionItem, type ExpressionLeaf, type SubstitutionOption } from './expression'

type Props = FieldControl & {
  fields: readonly ExpressionItem[]
  inputId: string
  inputRef: RefObject<HTMLInputElement | null>
  value: string
  onValueChange: (value: string) => void
  clearLabel: string
  insertLabel: string
  emptyLabel: string
  renderGroup: (entry: ReactElement, search: ReactElement) => ReactElement
}

function operand(item: ExpressionItem) {
  return `{${item.key}}`
}

export function SubstitutionCombobox({
  appearance, label, disabled, inputId, inputRef, fields, value, onValueChange, insertLabel, clearLabel, emptyLabel, renderGroup,
}: Props) {
  const catalog = useMemo(() => substitutionOptions(fields), [fields])
  const selected = catalog.fields.find(option => operand(option.item) === value) ?? null
  const [searching, setSearching] = useState(false)
  const actions = useRef<Combobox.Root.Actions>(null)
  const { contains } = Combobox.useFilter()
  const row = itemClasses(appearance)

  function pick(item: ExpressionLeaf) {
    onValueChange(operand(item))
    actions.current?.close()
    inputRef.current?.focus()
  }

  const popup = (
    <ComboboxPopup emptyLabel={emptyLabel}>
      <Combobox.List>
        {(option: SubstitutionOption) => {
          const { item } = option
          if (item.kind === 'group') return (
            <Menu.Root key={item.key} modal={false}>
              <Combobox.Item value={option} role="option" tabIndex={-1}
                render={<Menu.Trigger nativeButton={false} render={<div />} openOnHover />}
                className={`${row} justify-between data-popup-open:bg-elevated/50`}>
                <span className="truncate">{item.label}</span>
                <IconChevronRight aria-hidden className="shrink-0" />
              </Combobox.Item>
              <ExpressionPopup appearance={appearance} items={item.items} onPick={pick} side="right" finalFocus={inputRef} />
            </Menu.Root>
          )
          return (
            <Combobox.Item key={item.key} value={option} className={row}>
              <span className="truncate">{searching ? option.caption : item.label}</span>
            </Combobox.Item>
          )
        }}
      </Combobox.List>
    </ComboboxPopup>
  )

  return (
    <Combobox.Root<SubstitutionOption> disabled={disabled} actionsRef={actions} autoHighlight
      items={searching ? catalog.fields : catalog.root} value={selected}
      itemToStringLabel={option => option.path}
      itemToStringValue={option => option.item.key}
      filter={(option, query) => contains(option.path, query)}
      onInputValueChange={(text, details) => setSearching(details.reason === 'input-change' && !!text.trim())}
      onOpenChange={open => { if (!open) setSearching(false) }}
      onValueChange={(option, details) => {
        if (option?.item.kind === 'group') details.cancel()
        else onValueChange(option ? operand(option.item) : '')
      }}>
      {renderGroup(
        <>
          <ComboboxEntry inputId={inputId} ref={inputRef} label={label} appearance={appearance} arrow="none"
            items={[]} width="full" clearLabel={clearLabel} emptyLabel={emptyLabel}
            inputHint={searching ? undefined : selected?.path} onFocus={event => event.currentTarget.select()}
            onKeyDown={event => {
              if (event.key !== 'ArrowRight' || event.nativeEvent.isComposing || event.shiftKey
                || event.ctrlKey || event.altKey || event.metaKey) return
              const id = event.currentTarget.getAttribute('aria-activedescendant')
              const active = id && event.currentTarget.ownerDocument.getElementById(id)
              if (active && active.getAttribute('aria-haspopup') === 'menu') {
                event.preventDefault()
                active.click()
              }
            }} />
          {popup}
        </>,
        <Combobox.Trigger aria-labelledby={undefined} render={
          <ButtonControl label={insertLabel} appearance={{ ...appearance, variant: 'subtle', tone: 'content' }}
            iconOnly leading={<IconListSearch />} />
        } />,
      )}
    </Combobox.Root>
  )
}
