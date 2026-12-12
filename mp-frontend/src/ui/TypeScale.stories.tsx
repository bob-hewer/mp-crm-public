import { setupI18n } from '@lingui/core'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState } from 'react'
import en from '../../resources/i18n/en/type-scale.json'
import ru from '../../resources/i18n/ru/type-scale.json'
import {
  letterSpacing, lineHeight, textMetrics, textSize, textStyles as initial, textWeight, wordSpacing,
  type TextRole as Role, type TextStyle,
} from './typography'

// Intermediate sizes remain available for experiments without expanding the component API.
const sizes = {
  '11px': 'text-[11px]', xs: textSize.xs, '13px': 'text-[13px]', sm: textSize.sm,
  '15px': 'text-[15px]', md: textSize.md, lg: textSize.lg, xl: textSize.xl,
  '22px': 'text-[22px]', '2xl': textSize['2xl'], '28px': 'text-[28px]', '3xl': textSize['3xl'],
  '32px': 'text-[32px]', '4xl': textSize['4xl'], '40px': 'text-[40px]', '5xl': textSize['5xl'],
}
const pixels = { xs: 12, sm: 14, md: 16, lg: 18, xl: 20, '2xl': 24, '3xl': 30, '4xl': 36, '5xl': 48 }
const gaps = {
  0: 'gap-y-0', 4: 'gap-y-1', 8: 'gap-y-2', 12: 'gap-y-3',
  16: 'gap-y-4', 20: 'gap-y-5', 24: 'gap-y-6', 32: 'gap-y-8',
}

type Size = keyof typeof sizes

function sizeLabel(size: Size) {
  return size in pixels ? `${size} · ${pixels[size as keyof typeof pixels]}px` : size
}

type PreviewStyle = Omit<TextStyle, 'size'> & { size: Size }

function classes(role: Role, value: PreviewStyle) {
  return `${sizes[value.size]} ${textMetrics(role, value)}`
}

const roles = Object.keys(initial) as Role[]
const defaultGap = 16

function options(map: object) {
  return Object.keys(map).map(Number).sort((a, b) => a - b)
}
const controls = {
  weight: options(textWeight),
  leading: options(lineHeight),
  tracking: options(letterSpacing),
  words: options(wordSpacing),
  gap: options(gaps),
}
const controlNames = Object.keys(controls) as (keyof typeof controls)[]
const selectClass = 'mt-1 w-full rounded-md border border-slate-300 bg-white p-2 text-sm'

function TypeScale({ locale }: { locale: 'ru' | 'en' }) {
  const i18n = setupI18n({ locale, messages: { en, ru: ru satisfies typeof en } })
  const t = (id: keyof typeof en) => i18n._(id)
  const [active, setActive] = useState<Role>('body')
  const [draft, setDraft] = useState<Record<Role, PreviewStyle>>(initial)
  const [gap, setGap] = useState<keyof typeof gaps>(defaultGap)
  const [copyState, setCopyState] = useState<'copy' | 'copied' | 'manual'>('copy')
  const settings = [
    `Rubik · ${gaps[gap]}`,
    ...roles.map(role => `${role} (${draft[role].size}): ${classes(role, draft[role])}`),
  ].join('\n')

  async function copySettings() {
    try {
      await navigator.clipboard.writeText(settings)
      setCopyState('copied')
    } catch {
      setCopyState('manual')
    }
  }

  const samples = (side: 'base' | 'draft') => ({
    h1: <h1>{t('h1')}</h1>,
    h2: <h2>{t('h2')}</h2>,
    h3: <h3>{t('h3')}</h3>,
    h4: <h4>{t('h4')}</h4>,
    h5: <h5>{t('h5')}</h5>,
    h6: <h6>{t('h6')}</h6>,
    body: <p>{t('paragraph')}</p>,
    strong: <strong className="[font-weight:inherit]">{t('important')}</strong>,
    em: <em>{t('note')}</em>,
    code: <code className="font-[family-name:inherit]">CRM-2048 / order_id = 1024</code>,
    link: <a href={'#' + side + '-h2'} className="text-blue-700 hover:text-blue-900">{t('action')}</a>,
    small: <small className="text-[length:inherit] text-slate-600">{t('time')}</small>,
    numbers: <p>11 111,11 ₽<br />78 904,60 ₽</p>,
    del: <del className="text-slate-600">{t('old')}</del>,
    mark: <mark className="bg-amber-100 text-inherit">{t('highlight')}</mark>,
  })
  const label = (role: Role) => role.startsWith('h') ? role.toUpperCase() : t(role)
  function chooseRole(role: Role) {
    setActive(role)
    document.getElementById('draft-' + role)?.scrollIntoView({ block: 'center' })
  }

  return (
    <main lang={locale} className="min-h-screen bg-slate-50 p-3 text-slate-950 sm:p-6">
      <div className="mx-auto max-w-7xl">
        <header className="flex flex-wrap items-center gap-3">
          <div className="me-auto text-2xl font-semibold">{t('title')} · Rubik</div>
          <button className="cursor-pointer rounded-md bg-blue-700 px-3 py-2 text-sm font-medium text-white"
            onClick={copySettings}>
            {t(copyState === 'copied' ? 'copied' : 'copy')}
          </button>
          <button
            className="cursor-pointer text-sm font-medium text-blue-700 hover:underline"
            onClick={() => {
              setCopyState('copy')
              setDraft(initial)
              setGap(defaultGap)
            }}
          >
            {t('reset')}
          </button>
        </header>
        {copyState === 'manual' && (
          <label className="mt-3 block text-sm">
            {t('manual')}
            <textarea readOnly value={settings} rows={6} onFocus={event => event.target.select()}
              className="mt-1 w-full rounded-md border border-slate-300 bg-white p-2 font-mono text-xs" />
          </label>
        )}
        <p className="mt-2 text-sm text-slate-600">{t('hint')}</p>
        <div className="top-0 z-10 grid grid-cols-2 gap-3 bg-slate-50 py-4 text-xs font-medium sm:grid-cols-4 [@media(min-height:700px)]:sticky xl:grid-cols-8">
          <label className="col-span-2">{t('role')}
            <select className={selectClass} value={active} onChange={event => chooseRole(event.target.value as Role)}>
              {roles.map(role => <option key={role} value={role}>{label(role)}</option>)}
            </select>
          </label>
          <label>{t('size')}
            <select className={selectClass} value={draft[active].size} onChange={event => {
              setCopyState('copy')
              setDraft({ ...draft, [active]: { ...draft[active], size: event.target.value as Size } })
            }}>
              {(Object.keys(sizes) as Size[]).map(size => (
                <option key={size} value={size}>{sizeLabel(size)}</option>
              ))}
            </select>
          </label>
          {controlNames.map(key => (
            <label key={key}>{t(key)}
              <select
                className={selectClass}
                value={key === 'gap' ? gap : draft[active][key]}
                onChange={event => {
                  const value = Number(event.target.value)
                  setCopyState('copy')
                  if (key === 'gap') setGap(value as keyof typeof gaps)
                  else setDraft({ ...draft, [active]: { ...draft[active], [key]: value } })
                }}
              >
                {controls[key].map(value => <option key={value}>{value}</option>)}
              </select>
            </label>
          ))}
        </div>
        <div className="grid gap-4 md:grid-cols-2">
          {(['base', 'draft'] as const).map(side => {
            const editable = side === 'draft'
            const scale = editable ? draft : initial
            const examples = samples(side)
            return (
              <section key={side} className="min-w-0 rounded-xl border border-slate-200 bg-white p-4 last:order-first sm:p-6 md:last:order-none">
                <div className="mb-4 border-b border-slate-200 pb-3 font-semibold">{t(side)}</div>
                <div className={`grid ${gaps[editable ? gap : defaultGap]}`}>
                  {roles.map(role => {
                    const value = scale[role]
                    const selected = role === active
                    return (
                      <div key={role} id={side + '-' + role}
                        className={`min-w-0 scroll-mt-80 sm:scroll-mt-48 rounded-sm ${selected ? 'bg-blue-50 ring-4 ring-blue-50' : ''}`}>
                        <div className="mb-1 flex flex-wrap items-baseline gap-x-3 text-xs font-medium text-slate-500">
                          {editable ? (
                            <button className="cursor-pointer text-blue-700 hover:underline"
                              aria-pressed={selected} onClick={() => chooseRole(role)}>
                              {label(role)}
                            </button>
                          ) : label(role)}
                          <span className="font-mono">{sizeLabel(value.size)} / {value.leading} · {value.weight}</span>
                        </div>
                        <div className={`${classes(role, value)} wrap-anywhere [&>strong]:block [&>small]:block [&>em]:block [&>code]:block`}>
                          {examples[role]}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </section>
            )
          })}
        </div>
      </div>
    </main>
  )
}

const meta = { title: 'Foundations/Type Scale', component: TypeScale } satisfies Meta<typeof TypeScale>
export default meta
type Story = StoryObj<typeof meta>
export const Russian: Story = { args: { locale: 'ru' } }
export const English: Story = { args: { locale: 'en' } }
