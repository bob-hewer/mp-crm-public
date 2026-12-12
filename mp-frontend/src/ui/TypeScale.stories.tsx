import { setupI18n } from '@lingui/core'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState } from 'react'
import '@fontsource-variable/rubik/wght-italic.css'
import en from '../../resources/i18n/en/type-scale.json'
import ru from '../../resources/i18n/ru/type-scale.json'

const sizes = [11, 12, 13, 14, 15, 16, 18, 20, 22, 24, 28, 30, 32, 36, 40, 48]
const weights = [300, 400, 500, 600, 700, 800, 900]
const lineHeights = [1, 1.1, 1.2, 1.25, 1.375, 1.5, 1.625, 1.75, 2]
const tracking = [-0.05, -0.025, -0.01, 0, 0.01, 0.025, 0.05, 0.1]
const wordSpacing = [-0.05, 0, 0.05, 0.1, 0.15, 0.25]
const gaps = [0, 4, 8, 12, 16, 20, 24, 32]

function style(size: number, weight: number, leading: number, tracking = 0) {
  return { size, weight, leading, tracking, words: 0 }
}

const initial = {
  h1: style(36, 700, 1.2, -0.025),
  h2: style(30, 600, 1.25, -0.025),
  h3: style(24, 600, 1.25),
  h4: style(20, 600, 1.375),
  h5: style(18, 500, 1.375),
  h6: style(16, 500, 1.5),
  body: style(16, 400, 1.5),
  strong: style(16, 700, 1.5),
  em: style(16, 400, 1.5),
  code: style(14, 400, 1.5),
  link: style(16, 500, 1.5),
  small: style(12, 400, 1.5),
  numbers: style(14, 500, 1.5),
  del: style(14, 400, 1.5),
  mark: style(14, 400, 1.5),
}
type Role = keyof typeof initial
const roles = Object.keys(initial) as Role[]
const defaultGap = 16
const controls = { size: sizes, weight: weights, leading: lineHeights, tracking, words: wordSpacing, gap: gaps }
const controlNames = Object.keys(controls) as (keyof typeof controls)[]
const selectClass = 'mt-1 w-full rounded-md border border-slate-300 bg-white p-2 text-sm'

function TypeScale({ locale }: { locale: 'ru' | 'en' }) {
  const i18n = setupI18n({ locale, messages: { en, ru: ru satisfies typeof en } })
  const t = (id: keyof typeof en) => i18n._(id)
  const [active, setActive] = useState<Role>('body')
  const [draft, setDraft] = useState(initial)
  const [gap, setGap] = useState(defaultGap)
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
    code: <code className="font-mono">CRM-2048 / order_id = 1024</code>,
    link: <a href={'#' + side + '-h2'} className="text-blue-700 underline underline-offset-2 hover:text-blue-900">{t('action')}</a>,
    small: <small className="text-[length:inherit] text-slate-600">{t('time')}</small>,
    numbers: <p className="tabular-nums">11 111,11 ₽<br />78 904,60 ₽</p>,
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
        <header className="flex items-center justify-between gap-3">
          <div className="text-2xl font-semibold">{t('title')} · Rubik</div>
          <button
            className="cursor-pointer text-sm font-medium text-blue-700 hover:underline"
            onClick={() => {
              setDraft(initial)
              setGap(defaultGap)
            }}
          >
            {t('reset')}
          </button>
        </header>
        <p className="mt-2 text-sm text-slate-600">{t('hint')}</p>
        <div className="top-0 z-10 grid grid-cols-2 gap-3 bg-slate-50 py-4 text-xs font-medium sm:grid-cols-4 [@media(min-height:700px)]:sticky xl:grid-cols-8">
          <label className="col-span-2">{t('role')}
            <select className={selectClass} value={active} onChange={event => chooseRole(event.target.value as Role)}>
              {roles.map(role => <option key={role} value={role}>{label(role)}</option>)}
            </select>
          </label>
          {controlNames.map(key => (
            <label key={key}>{t(key)}
              <select
                className={selectClass}
                value={key === 'gap' ? gap : draft[active][key]}
                onChange={event => {
                  const value = Number(event.target.value)
                  if (key === 'gap') setGap(value)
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
                <div className="grid" style={{ rowGap: editable ? gap : defaultGap }}>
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
                          <span className="font-mono">{value.size}px / {value.leading} · {value.weight}</span>
                        </div>
                        <div className="wrap-anywhere [&>strong]:block [&>small]:block [&>em]:block [&>code]:block" style={{
                          fontSize: value.size,
                          fontWeight: value.weight,
                          lineHeight: value.leading,
                          letterSpacing: value.tracking + 'em',
                          wordSpacing: value.words + 'em',
                        }}>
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
