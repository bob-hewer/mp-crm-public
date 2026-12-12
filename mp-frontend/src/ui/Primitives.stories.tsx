import { Button } from '@base-ui/react/button'
import type { Meta, StoryObj } from '@storybook/react-vite'
import {
  IconAdjustmentsHorizontal, IconArrowRight, IconCheck, IconCopy, IconMoon, IconPlus, IconPin, IconRefresh,
  IconRestore, IconSearch, IconSun, IconX,
} from '@tabler/icons-react'
import { useRef, useState } from 'react'
import { ButtonControl, InputControl, ToggleControl } from './ActionControls'
import { ComboboxControl, SelectControl } from './ChoiceControls'
import { MonacoInput } from './MonacoInput'
import { ControlGroup } from './ControlGroup'
import { CommonSettings, PrimitiveSettings } from './PrimitiveSettings'
import { CheckboxControl, NumberControl, RadioControl, SwitchControl, TextareaControl } from './ValueControls'
import { variants, type Variant } from './button-preview'
import type { ControlAppearance } from './control-appearance'
import { ControlPortalContext } from './control-portal'
import { initialThemes, themeVariables } from './order-theme'
import {
  buttonSegmentVariant, choices, choiceRows, entries, initialOptions, rows, secondary, segmentVariant, useLabels,
  type Labels, type Options, type Panel, type Row, type Segment,
} from './primitive-preview'

type SampleProps = { t: Labels; options: Options; appearance: ControlAppearance }

function InputSample({ t, options, appearance, monaco }: SampleProps & { monaco: boolean }) {
  const Input = monaco ? MonacoInput : InputControl
  const [value, setValue] = useState('CRM-42')
  return (
    <Input appearance={appearance} label={t(monaco ? 'monaco' : 'input')} placeholder={t('search')}
      value={value} onValueChange={setValue}
      leading={options.leading && <IconSearch />} trailing={options.trailing && <IconCheck />}
      leadingAction={options.leadingAction ? {
        label: t('restore'), icon: <IconRestore />, onClick: () => setValue('CRM-42'),
      } : undefined}
      trailingAction={options.trailingAction ? {
        label: t('clear'), icon: <IconX />, onClick: () => setValue(''),
      } : undefined} />
  )
}

function ValueSample({ t, appearance, column }: {
  t: Labels; appearance: ControlAppearance; column: typeof secondary[number]
}) {
  const choice = { ...appearance, variant: appearance.variant === 'none' ? 'none' as const : 'ghost' as const }
  switch (column) {
    case 'number': return <NumberControl appearance={appearance} label={t('number')} defaultValue={12}
      increase={t('increaseMetric')} decrease={t('decreaseMetric')} />
    case 'textarea': return <TextareaControl appearance={appearance} label={t('lineNote')} />
    case 'checkbox': return <CheckboxControl appearance={choice} label={t('pay')} defaultChecked />
    case 'radio': return <RadioControl appearance={choice} label={t('radio')}
      options={[t('yes'), t('no')]} defaultValue={t('yes')} />
    case 'switch': return <SwitchControl appearance={choice} label={t('on')} defaultChecked />
  }
}

function GroupSample({ t, options, appearance, row }: SampleProps & { row: Row }) {
  const [amount, setAmount] = useState('120')
  const [confirmed, setConfirmed] = useState(false)
  const amountIndex = options.segments.findIndex(entry => entry.kind === 'input' || entry.kind === 'monaco')
  const segment = (item: Segment, index: number) => {
    const look = { ...appearance, tone: item.tone, variant: segmentVariant(item, row) }
    const label = `${t(item.kind)} ${index + 1}`
    switch (item.kind) {
      case 'toggle':
        return <ToggleControl key={index} label={t('pin')} iconOnly leading={<IconPin />}
          appearance={{ ...look, variant: buttonSegmentVariant(item, row) }}
          iconSize={options.icon === 'auto' ? undefined : options.icon} />
      case 'button':
        return <ButtonControl key={index} label={t('add')} appearance={{ ...look, variant: buttonSegmentVariant(item, row) }} iconOnly leading={confirmed && amountIndex < 0 ? <IconCheck /> : <IconPlus />}
          iconSize={options.icon === 'auto' ? undefined : options.icon}
          onClick={() => amountIndex < 0 ? setConfirmed(!confirmed) : setAmount(String((Number(amount) || 0) + 1))} />
      case 'input':
      case 'monaco': {
        const Input = item.kind === 'monaco' ? MonacoInput : InputControl
        return <Input key={index === amountIndex ? 'amount' : index} label={label} appearance={look}
          {...(index === amountIndex ? { value: amount, onValueChange: setAmount } : { defaultValue: '' })} />
      }
      case 'select':
      case 'combo': {
        const Choice = item.kind === 'select' ? SelectControl : ComboboxControl
        const arrow = options[item.kind]
        return <Choice key={index} appearance={look} items={['RUB', 'EUR', 'USD']} defaultValue="RUB"
          arrow={arrow === 'auto' ? undefined : arrow} label={label} emptyLabel={t('empty')} />
      }
      default: return <ValueSample key={index} appearance={look} t={t} column={item.kind} />
    }
  }
  return <ControlGroup appearance={appearance} label={t('group')}>{options.segments.map(segment)}</ControlGroup>
}

const columns = ['input', 'monaco', 'select', 'combo', 'group'] as const
type Column = typeof columns[number] | typeof secondary[number]

function ButtonSample({ appearance, t, options, toggle }: {
  toggle: boolean
  appearance: ControlAppearance<Variant>; t: Labels; options: Options
}) {
  const [done, setDone] = useState(false)
  const props = {
    appearance, iconOnly: options.iconOnly, iconSize: options.icon === 'auto' ? undefined : options.icon,
    trailing: options.right && <IconArrowRight />,
    loading: options.loading === 'off' ? undefined : options.loading,
  }
  if (toggle) return <ToggleControl {...props} label={t('pin')} leading={options.left && <IconPin />} />
  return <ButtonControl {...props} label={done ? t('done') : t('buttonLabel')} onClick={() => setDone(!done)}
    leading={options.left && (done ? <IconCheck /> : <IconPlus />)} />
}

function sharedAppearance(options: Options, dark: boolean) {
  return {
    size: options.size, fontSize: options.font === 'auto' ? options.size : options.font,
    radius: options.radius, border: options.border, dark,
  }
}

function Sample({ t, options, appearance, column, row }: SampleProps & { column: Column; row: Row }) {
  const shared = { t, options, appearance }
  switch (column) {
    case 'input':
    case 'monaco': return <InputSample {...shared} monaco={column === 'monaco'} />
    case 'group': return <GroupSample {...shared} row={row} />
    case 'select':
    case 'combo': {
      const Choice = column === 'select' ? SelectControl : ComboboxControl
      const arrow = options[column]
      const items = column === 'select'
        ? [t('newOrder'), t('readyOrder'), t('closedOrder')]
        : [t('moscow'), t('kazan'), t('perm'), t('tomsk')]
      return <Choice appearance={appearance} label={t(column)} items={items} defaultValue={items[0]}
        arrow={arrow === 'auto' ? undefined : arrow} emptyLabel={t('empty')} />
    }
    default: return <ValueSample t={t} appearance={appearance} column={column} />
  }
}

function Matrix({ t, options, dark, open, headings = columns }: {
  t: Labels; options: Options; dark: boolean; open: (panel: Panel) => void; headings?: readonly Column[]
}) {
  const caption = headings === choices ? t('choiceControls') : headings === entries ? t('additional') : t('primaryControls')
  const variants = headings === choices ? choiceRows : rows
  return (
    <section className="overflow-auto rounded-xl border-card border-outline bg-surface">
      <table className="w-full text-start" aria-label={caption}>
        <thead className="text-sm text-muted">
          <tr>
            <th className="sticky left-0 z-10 bg-surface px-4 py-3 text-start font-semibold">{t('buttonVariant')}</th>
            {headings.map(key => (
              <th key={key} scope="col" className="px-3 py-3 text-start font-semibold">
                {key === 'number' || key === 'textarea' || key === 'checkbox' || key === 'radio' || key === 'switch'
                  ? t(key)
                  : <Button onClick={() => open(key === 'monaco' ? 'input' : key)}
                      className="inline-flex cursor-pointer items-center gap-2 whitespace-nowrap hover:text-content">
                      {t(key)}<IconAdjustmentsHorizontal aria-hidden className="size-4" />
                    </Button>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {variants.map(row => {
            const appearance = { ...sharedAppearance(options, dark), variant: row }
            return (
              <tr key={row} className="border-t-rule border-t-divider">
                <th scope="row" className="sticky left-0 z-10 whitespace-nowrap bg-surface px-4 text-start font-mono text-xs font-medium text-muted">
                  {row}
                </th>
                {headings.map(column => (
                  <td key={column} className="px-3 py-2.5">
                    <div className={column === 'group' ? 'w-max' : 'min-w-36'}>
                      <Sample t={t} column={column} row={row} options={options} appearance={appearance} />
                    </div>
                  </td>
                ))}
              </tr>
            )
          })}
        </tbody>
      </table>
    </section>
  )
}

const tool = 'inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-outline bg-surface px-3 py-2 text-sm font-medium hover:text-content'

function Primitives({ locale }: { locale: 'ru' | 'en' }) {
  const t = useLabels(locale)
  const [dark, setDark] = useState(false)
  const [options, setOptions] = useState(initialOptions)
  const [panel, show] = useState<Panel | null>(null)
  const [copy, setCopy] = useState<'copied' | 'manual'>()
  const portal = useRef<HTMLDivElement>(null)
  const serialized = JSON.stringify(options, null, 2)
  function change(patch: Partial<Options>) {
    setOptions(current => ({ ...current, ...patch }))
    setCopy(undefined)
  }
  const props = { t, options, dark, open: show }
  return (
    <ControlPortalContext.Provider value={portal}>
      <main lang={locale} style={themeVariables(initialThemes[dark ? 'dark' : 'light'], dark)}
        className={`min-h-dvh bg-page px-3 py-5 font-sans text-content sm:p-6 ${dark ? 'scheme-dark' : 'scheme-light'}`}>
        <div className="mx-auto grid max-w-7xl grid-cols-1 gap-4">
          <header className="flex flex-wrap items-center justify-between gap-3">
            <h1 className="text-2xl font-semibold tracking-tight">{t('primitives')}</h1>
            <div className="flex flex-wrap items-center gap-2">
              <Button className={tool} onClick={() => change(initialOptions)}>
                <IconRefresh className="size-4" />{t('reset')}
              </Button>
              <Button className={tool} onClick={async () => {
                try { await navigator.clipboard.writeText(serialized); setCopy('copied') }
                catch { setCopy('manual') }
              }}>
                <IconCopy className="size-4" />{t(copy === 'copied' ? 'copied' : 'copyControls')}
              </Button>
              <Button className={tool} onClick={() => setDark(!dark)}>
                {dark ? <IconSun className="size-4" /> : <IconMoon className="size-4" />}{t(dark ? 'light' : 'dark')}
              </Button>
            </div>
          </header>
          {copy === 'manual' && <label>{t('manual')}<textarea className="block w-full font-mono" readOnly value={serialized} onFocus={e => e.target.select()} /></label>}
          <div className="flex flex-wrap items-end gap-3 rounded-xl border-card border-outline bg-surface p-4">
            <CommonSettings t={t} options={options} change={change} />
            <Button className={tool} onClick={() => show('frame')}>
              <IconAdjustmentsHorizontal className="size-4" />{t('frame')}
            </Button>
            <p className="self-center text-sm text-muted lg:ms-auto">{t('columnHint')}</p>
          </div>
          {(['button', 'toggle'] as const).map(kind => (
            <section key={kind} className="flex flex-wrap items-center gap-5 overflow-auto rounded-xl border-card border-outline bg-surface px-4 py-3">
              <Button className="inline-flex cursor-pointer items-center gap-2 text-sm font-semibold text-muted hover:text-content"
                onClick={() => show('button')}>
                {t(kind)}<IconAdjustmentsHorizontal aria-hidden className="size-4" />
              </Button>
              {variants.map(variant => (
                <div key={variant} className="grid justify-items-center gap-2">
                  <span className="font-mono text-xs text-muted">{variant}</span>
                  <ButtonSample toggle={kind === 'toggle'} t={t} options={options} appearance={{ ...sharedAppearance(options, dark), variant }} />
                </div>
              ))}
            </section>
          ))}
          <Matrix {...props} />
          <h2 className="mt-2 text-lg font-semibold">{t('additional')}</h2>
          <div className="grid items-start gap-4 xl:grid-cols-2">
            <Matrix {...props} headings={entries} />
            <Matrix {...props} headings={choices} />
          </div>
        </div>
        <div ref={portal} />
        {panel && <PrimitiveSettings panel={panel} t={t} options={options} change={change}
          show={show} close={() => show(null)} dark={dark} />}
      </main>
    </ControlPortalContext.Provider>
  )
}

const meta = { title: 'Foundations/Primitives', component: Primitives } satisfies Meta<typeof Primitives>
export default meta
type Story = StoryObj<typeof meta>
export const Russian: Story = { args: { locale: 'ru' } }
export const English: Story = { args: { locale: 'en' } }
