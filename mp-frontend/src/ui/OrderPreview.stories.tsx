import type { Meta, StoryObj } from '@storybook/react-vite'
import { IconAdjustments, IconCopy, IconMinus, IconMoon, IconPlus, IconSun, IconTruck } from '@tabler/icons-react'
import { useState } from 'react'
import { ButtonEditor, OrderButtons } from './OrderButtons'
import { buttonDefaults, buttonSettings, type ButtonStyles, type Variant } from './button-preview'
import { ControlSizeEditor } from './ControlSizeEditor'
import { defaultControlScale, exportControlScale, scaleVariables, type ControlScale } from './control-size'
import { FloatingPreviewPanel } from './FloatingPreviewPanel'
import { OrderThemeEditor } from './OrderThemeEditor'
import { exportThemes, initialThemes, themeVariables, type Theme } from './order-theme'
import { fonts } from './preview-fonts'
import './preview-fonts.css'
import {
  classes, controls, gaps, lowercaseAxis, roles, sizeLabel, sizes, useTypePreview, type Size,
} from './type-preview'
import type { TextRole } from './typography'

const columns = ['weight', 'leading', 'tracking', 'words'] as const
const headings = {
  weight: 'shortWeight', leading: 'shortLeading', tracking: 'shortTracking', words: 'shortWords',
} as const
const shortNames = {
  code: 'shortCode', body: 'shortBody', strong: 'shortStrong', del: 'shortDel', numbers: 'shortNumbers',
} as const
const products = [
  ['desk', 2, '96 000 ₽'],
  ['chair', 4, '72 000 ₽'],
  ['lamp', 2, '16 500 ₽'],
] as const

type Preview = ReturnType<typeof useTypePreview> & { scale: ControlScale }

function Matrix({ preview, dark }: { preview: Preview; dark: boolean }) {
  const { t, label, family, changeFamily, draft, gap, update } = preview
  const stepButton = 'grid size-6 shrink-0 cursor-pointer place-items-center rounded border border-current/20 hover:bg-blue-500/10 disabled:cursor-default disabled:opacity-40'
  const surface = dark ? 'bg-slate-900' : 'bg-white'
  const head = dark ? 'bg-slate-800 text-slate-300' : 'bg-slate-100 text-slate-600'
  const select = `w-full cursor-pointer rounded border px-1 py-1 text-xs tabular-nums focus:outline-2 focus:outline-blue-500 ${dark
    ? 'border-slate-700 bg-slate-900 hover:border-slate-400'
    : 'border-slate-200 bg-white hover:border-slate-400'}`

  return (
    <>
      <div className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
        <select aria-label={t('family')} className={`${select} min-w-0 max-w-32`} value={family}
          onChange={event => changeFamily(event.target.value)}>
          {fonts.map(font => <option key={font.name}>{font.name}</option>)}
        </select>
        <label className="flex items-center gap-1 whitespace-nowrap text-xs">
          {t('shortGap')}
          <select className={select} value={gap} onChange={event => preview.changeGap(event.target.value)}>
            {controls.gap.map(value => <option key={value}>{value}</option>)}
          </select>
        </label>
      </div>
      {preview.lowercaseHeight !== undefined && (
        <div className="flex items-center gap-2 px-3 pb-2 text-xs tabular-nums">
          <label htmlFor="order-ytlc" className="shrink-0">
            <span className="hidden sm:inline">{t('lowercaseHeight')} · </span>YTLC
          </label>
          <input id="order-ytlc" type="range" className="min-w-0 flex-1 cursor-pointer accent-blue-600"
            aria-label={t('lowercaseHeight') + ' (YTLC)'}
            min={lowercaseAxis.min} max={lowercaseAxis.max} step={1} value={preview.lowercaseHeight}
            onChange={event => preview.changeHeight(event.target.valueAsNumber)} />
          <output htmlFor="order-ytlc" className="font-semibold">{preview.lowercaseHeight}</output>
          {[lowercaseAxis.min, 500, lowercaseAxis.default, lowercaseAxis.max].map(value => (
            <button key={value} aria-pressed={value === preview.lowercaseHeight}
              className="cursor-pointer rounded border border-current/20 px-1.5 py-1 hover:bg-blue-500/10 aria-pressed:bg-blue-600 aria-pressed:text-white"
              onClick={() => preview.changeHeight(value)}>{value}</button>
          ))}
        </div>
      )}
      <div className="min-h-0 overflow-auto overscroll-contain">
        <table className="w-full min-w-[560px] table-fixed text-left text-xs">
          <thead className={`sticky top-0 z-10 ${head}`}>
            <tr className="[&>th]:px-2 [&>th]:py-2 [&>th]:font-medium">
              <th scope="col" className={`sticky left-0 w-32 ${head}`}>{t('role')}</th>
              <th scope="col" className="w-28">
                <div className="flex items-center justify-between">
                  <button type="button" className={stepButton} disabled={!preview.canResize(-1)}
                    aria-label={t('decreaseAll')} title={t('decreaseAll')} onClick={() => preview.resizeAll(-1)}>
                    <IconMinus size={15} />
                  </button>
                  {t('size')}
                  <button type="button" className={stepButton} disabled={!preview.canResize(1)}
                    aria-label={t('increaseAll')} title={t('increaseAll')} onClick={() => preview.resizeAll(1)}>
                    <IconPlus size={15} />
                  </button>
                </div>
              </th>
              {columns.map(key => <th scope="col" key={key} title={t(key)}>{t(headings[key])}</th>)}
            </tr>
          </thead>
          <tbody>
            {roles.map(role => (
              <tr key={role} className="focus-within:bg-blue-500/10 hover:bg-blue-500/5 [&>td]:p-0.5">
                <th scope="row" className={`sticky left-0 px-2 font-medium ${surface}`}>
                  {role in shortNames ? t(shortNames[role as keyof typeof shortNames]) : label(role)}
                </th>
                <td>
                  <select className={select} aria-label={`${label(role)} · ${t('size')}`} value={draft[role].size}
                    onChange={event => update(role, 'size', event.target.value)}>
                    {(Object.keys(sizes) as Size[]).map(size => (
                      <option key={size} value={size}>{sizeLabel(size, preview.scale)}</option>
                    ))}
                  </select>
                </td>
                {columns.map(key => (
                  <td key={key}>
                    <select className={select} aria-label={`${label(role)} · ${t(key)}`} value={draft[role][key]}
                      onChange={event => update(role, key, event.target.value)}>
                      {controls[key].map(value => <option key={value}>{value}</option>)}
                    </select>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  )
}

const tabs = ['appearance', 'title', 'buttons', 'controlSizes'] as const
type Tab = typeof tabs[number]
const resets = { appearance: 'resetTheme', title: 'resetType', buttons: 'resetButtons', controlSizes: 'resetSizes' } as const

type SettingsProps = {
  changeScale: (value: ControlScale) => void
  active: Tab
  show: (tab: Tab) => void
  variant: Variant
  choose: (value: Variant) => void
  buttons: ButtonStyles
  changeButtons: (value: ButtonStyles) => void
  preview: Preview
  dark: boolean
  toggle: () => void
  close: () => void
  theme: Theme
  onChange: (theme: Theme) => void
}

function Settings({
  preview, dark, toggle, close, theme, onChange, active, show, variant, choose, buttons, changeButtons, changeScale,
}: SettingsProps) {
  const { t, settings, copySettings, copyState } = preview
  const tab = 'cursor-pointer rounded-md px-0.5 text-[11px] sm:px-2 sm:text-xs py-1.5 font-medium aria-pressed:bg-blue-700 aria-pressed:text-white'
  const toolbar = (
    <>
      {tabs.map(item => (
        <button key={item} className={tab} aria-pressed={active === item} onClick={() => show(item)}>
          {t(item)}
        </button>
      ))}
      <button className="flex cursor-pointer items-center gap-1 rounded p-1.5 hover:bg-current/10"
        aria-label={t(dark ? 'light' : 'dark')} title={t(dark ? 'light' : 'dark')} onClick={toggle}>
        {dark ? <IconSun size={16} /> : <IconMoon size={16} />}
      </button>
    </>
  )

  return (
    <FloatingPreviewPanel t={t} dark={dark} close={close} toolbar={toolbar}>
      {active === 'appearance' && <OrderThemeEditor t={t} theme={theme} onChange={onChange} />}
      {active === 'title' && <Matrix preview={preview} dark={dark} />}
      {active === 'controlSizes' && <ControlSizeEditor t={t} scale={preview.scale} change={changeScale} />}
      {active === 'buttons' && (
        <ButtonEditor preview={preview} variant={variant} choose={choose} recipe={buttons[variant]}
          change={recipe => changeButtons({ ...buttons, [variant]: recipe })} />
      )}
      {copyState === 'manual' && (
        <label className="shrink-0 px-3 text-xs">{t('manual')}
          <textarea readOnly value={settings} rows={2} onFocus={event => event.target.select()}
            className="block w-full rounded border p-1 font-mono" />
        </label>
      )}
      <footer className="mt-auto flex shrink-0 items-center justify-between gap-2 border-t border-current/10 px-3 py-2 text-xs">
        <button className="cursor-pointer hover:underline" onClick={() => {
          if (active === 'appearance') onChange(initialThemes[dark ? 'dark' : 'light'])
          else if (active === 'buttons') changeButtons(buttonDefaults(dark))
          else if (active === 'controlSizes') changeScale(defaultControlScale())
          else preview.reset()
        }}>{t(resets[active])}</button>
        <button className="flex cursor-pointer items-center gap-2 rounded-md bg-blue-700 px-3 py-2 font-medium text-white hover:bg-blue-800"
          onClick={copySettings}>
          <IconCopy size={15} />{t(copyState === 'copied' ? 'copied' : 'copyAll')}
        </button>
      </footer>
    </FloatingPreviewPanel>
  )
}

function OrderPreview({ locale }: { locale: 'ru' | 'en' }) {
  const [dark, setDark] = useState(false)
  const [themes, setThemes] = useState(initialThemes)
  const mode = dark ? 'dark' : 'light'
  const theme = themes[mode]
  const [buttons, setButtons] = useState(() => ({ light: buttonDefaults(false), dark: buttonDefaults(true) }))
  const [active, show] = useState<Tab>('appearance')
  const [variant, choose] = useState<Variant>('solid')
  const [scale, changeScale] = useState(defaultControlScale)
  const typography = useTypePreview(locale, [
    exportThemes(themes),
    exportControlScale(scale),
    '[buttons.light]', buttonSettings(buttons.light),
    '[buttons.dark]', buttonSettings(buttons.dark),
  ].join('\n'))
  const preview = { ...typography, scale }
  const { t, draft, gap, family } = preview
  const [open, setOpen] = useState(true)
  const font = fonts.find(font => font.name === family)?.family
  const text = (role: TextRole) => classes(role, draft[role])
  const surface = dark ? 'bg-slate-900 border-slate-700' : 'bg-white border-slate-200'
  const card = `min-w-0 rounded-2xl p-5 bg-(--order-surface) border-(length:--order-border-width) border-(--order-border) ${theme.elevation} shadow-(color:--order-shadow)`
  const muted = 'text-(color:--order-muted)'

  return (
    <div lang={locale} style={themeVariables(theme)}
      className={`min-h-dvh bg-(--order-page) text-(color:--order-text) ${dark ? 'scheme-dark' : 'scheme-light'}`}>
      <div style={scaleVariables(scale)} className="mx-auto max-w-6xl px-3 pb-12 sm:px-6">
        <header className="flex flex-wrap items-center justify-between gap-2 py-4 text-sm">
          <span className={muted}>{t('details')}</span>
          <button onClick={() => setDark(!dark)}
            className={`flex cursor-pointer items-center gap-2 rounded-full border px-3 py-1.5 ${surface}`}>
            {dark ? <IconSun size={16} /> : <IconMoon size={16} />}
            {t(dark ? 'light' : 'dark')}
          </button>
        </header>
        <main className={`@container grid wrap-anywhere ${font} ${gaps[gap]}`}
          style={{
            fontVariationSettings: preview.lowercaseHeight === undefined ? 'normal' : `"YTLC" ${preview.lowercaseHeight}`,
          }}>
          <div className="flex flex-wrap items-center gap-3">
            <h1 className={text('h1')}>{t('order')}</h1>
            <span className={`${text('small')} rounded-full bg-teal-500/15 px-3 py-1 ${dark ? 'text-teal-300' : 'text-teal-800'}`}>
              {t('status')}
            </span>
          </div>
          <div className={`grid gap-x-4 @lg:grid-cols-2 ${gaps[gap]}`}>
            <section className={`${card} flex flex-col items-start gap-2`}>
              <span className={`${text('small')} ${muted}`}>{t('total')}</span>
              <h2 className={text('h2')}>184 500 ₽</h2>
              <div className="my-1 h-1.5 w-full rounded-full bg-teal-500/20">
                <div className="h-full w-1/2 rounded-full bg-teal-500" />
              </div>
              <p className={text('body')}>{t('paid')}</p>
            </section>
            <section className={`${card} grid content-start gap-1`}>
              <span className={`${text('small')} ${muted}`}>{t('client')}</span>
              <h4 className={text('h4')}>{t('company')}</h4>
              <p className={text('body')}>{t('person')}</p>
              <a className={`${text('link')} mt-2 w-fit ${dark ? 'text-blue-300' : 'text-blue-700'}`}
                href="mailto:orders@example.com">{t('contact')}</a>
            </section>
          </div>
          <section className={card}>
            <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
              <h3 className={text('h3')}>{t('items')}</h3>
              <code className={`${text('code')} ${muted}`}>SO-2026-0482</code>
            </div>
            <div className="overflow-auto">
              <table className="w-full text-left">
                <thead className={`${text('small')} ${muted}`}>
                  <tr className="[&>th]:py-2 [&>th]:font-[weight:inherit]">
                    <th>{t('product')}</th><th className="text-center">{t('qty')}</th>
                    <th className="text-right">{t('amount')}</th>
                  </tr>
                </thead>
                <tbody>
                  {products.map(([name, count, amount]) => (
                    <tr key={name} className="border-t-(length:--order-divider-width) border-t-(--order-divider) [&>td]:py-2.5">
                      <td className={text('body')}>{t(name)}</td>
                      <td className={`${text('numbers')} px-3 text-center`}>{count}</td>
                      <td className={`${text('numbers')} text-right whitespace-nowrap`}>{amount}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
          <div className={`grid gap-x-4 @2xl:grid-cols-2 ${gaps[gap]}`}>
            <section className={`${card} grid content-start gap-2`}>
              <h5 className={`${text('h5')} flex items-center gap-2`}><IconTruck size={20} />{t('delivery')}</h5>
              <p className={text('body')}>{t('address')}</p>
              <del className={`${text('del')} ${muted}`}>{t('before')}</del>
              <strong className={text('strong')}>{t('after')}</strong>
            </section>
            <section className={`${card} grid content-start gap-2`}>
              <h6 className={text('h6')}>{t('comment')}</h6>
              <em className={text('em')}>{t('message')}</em>
              <p className={text('body')}>
                <mark className={`${text('mark')} rounded bg-amber-300/35 px-1 text-inherit`}>{t('attention')}</mark>
                {' '}{t('instruction')}
              </p>
            </section>
          </div>
          <section className={card}>
            <OrderButtons preview={preview} styles={buttons[mode]} edit={row => {
              choose(row)
              show('buttons')
              setOpen(true)
            }} />
          </section>
        </main>
      </div>
      <div className={open ? '' : 'invisible'} inert={!open}>
        <Settings changeScale={changeScale} active={active} show={show} variant={variant} choose={choose}
          buttons={buttons[mode]} changeButtons={value => setButtons({ ...buttons, [mode]: value })}
          preview={preview} dark={dark} theme={theme} close={() => setOpen(false)}
          toggle={() => setDark(!dark)} onChange={value => setThemes({ ...themes, [mode]: value })} />
      </div>
      {!open && <button onClick={() => setOpen(true)}
            className="fixed right-4 bottom-4 flex cursor-pointer items-center gap-2 rounded-full bg-blue-700 px-4 py-3 text-sm font-medium text-white shadow-lg">
            <IconAdjustments size={18} />{t('openPanel')}
          </button>}
    </div>
  )
}

const meta = { title: 'Foundations/Order Preview', component: OrderPreview } satisfies Meta<typeof OrderPreview>
export default meta
type Story = StoryObj<typeof meta>
export const Russian: Story = { args: { locale: 'ru' } }
export const English: Story = { args: { locale: 'en' } }
