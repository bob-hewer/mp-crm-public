import { setupI18n } from '@lingui/core'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState } from 'react'
import '@fontsource-variable/commissioner'
import '@fontsource-variable/geologica'
import '@fontsource-variable/golos-text'
import '@fontsource-variable/ibm-plex-sans'
import '@fontsource-variable/inter'
import '@fontsource-variable/manrope'
import '@fontsource-variable/montserrat'
import '@fontsource-variable/mulish'
import '@fontsource-variable/nunito-sans'
import '@fontsource-variable/onest'
import '@fontsource-variable/rubik'
import '@fontsource-variable/source-sans-3'
import en from '../../resources/i18n/en/typography.json'
import ru from '../../resources/i18n/ru/typography.json'

const fonts = [
  { name: 'Onest', family: "font-['Onest_Variable']" },
  { name: 'Commissioner', family: "font-['Commissioner_Variable']" },
  { name: 'Geologica', family: "font-['Geologica_Variable']" },
  { name: 'Rubik', family: "font-['Rubik_Variable']" },
  { name: 'Nunito Sans', family: "font-['Nunito_Sans_Variable']" },
  { name: 'Montserrat', family: "font-['Montserrat_Variable']" },
  { name: 'IBM Plex Sans', family: "font-['IBM_Plex_Sans_Variable']" },
  { name: 'Source Sans 3', family: "font-['Source_Sans_3_Variable']" },
  { name: 'Mulish', family: "font-['Mulish_Variable']" },
  { name: 'Golos Text', family: "font-['Golos_Text_Variable']" },
  { name: 'Inter', family: "font-['Inter_Variable']" },
  { name: 'Manrope', family: "font-['Manrope_Variable']" },
]

const orders = [
  ['first', '18 120,00 ₽'],
  ['second', '77 495,30 ₽'],
  ['third', '11 111,11 ₽'],
] as const

function Comparison({ locale }: { locale: 'ru' | 'en' }) {
  const [selected, setSelected] = useState<string[]>([])
  const visible = selected.length ? fonts.filter(font => selected.includes(font.name)) : fonts

  // Keep the specimen translations and fonts out of the application bundle.
  const i18n = setupI18n({ locale, messages: { en, ru: ru satisfies typeof en } })
  const t = (id: keyof typeof en) => i18n._(id)

  return (
    <main lang={locale} className="min-h-screen bg-slate-50 p-4 text-slate-950 sm:p-8">
      <div className="mx-auto max-w-7xl">
        <h1 className="mb-6 text-2xl font-semibold">{t('title')}</h1>
        <fieldset className="mb-6">
          <legend className="mb-2 text-sm text-slate-700">{t('filter')}</legend>
          <div className="flex flex-wrap gap-2">
            {fonts.map(({ name, family }) => (
              <label
                key={name}
                className={`${family} flex cursor-pointer items-center gap-2 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm has-checked:border-blue-600 has-checked:bg-blue-50`}
              >
                <input
                  type="checkbox"
                  checked={selected.includes(name)}
                  onChange={event => {
                    setSelected(event.target.checked
                      ? [...selected, name]
                      : selected.filter(item => item !== name))
                  }}
                />
                {name}
              </label>
            ))}
            <button
              type="button"
              disabled={!selected.length}
              onClick={() => setSelected([])}
              className="cursor-pointer px-2 text-sm text-blue-700 disabled:cursor-default disabled:text-slate-500"
            >
              {t('reset')}
            </button>
          </div>
        </fieldset>
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {visible.map(({ name, family }) => (
            <section key={name} className="rounded-xl border border-slate-200 bg-white">
              <h2 className="border-b border-slate-200 px-5 py-4 text-base font-semibold">{name}</h2>
              <div className={`${family} space-y-6 p-5 text-sm`}>
                <div>
                  <h3 className="text-xl font-semibold">{t('heading')}</h3>
                  <p className="mt-2 text-slate-700">{t('body')}</p>
                </div>
                <dl>
                  <dt className="text-xs font-medium text-slate-600">{t('label')}</dt>
                  <dd className="mt-1 text-base">{t('name')}</dd>
                </dl>
                <div className="grid grid-cols-3 divide-x divide-slate-300 rounded-lg border border-slate-300 text-center font-medium">
                  <span className="py-2">{t('day')}</span>
                  <span className="bg-slate-100 py-2">{t('week')}</span>
                  <span className="py-2">{t('month')}</span>
                </div>
                <table className="w-full text-left">
                  <thead className="text-xs text-slate-600">
                    <tr>
                      <th className="pb-2 font-medium">{t('client')}</th>
                      <th className="pb-2 text-right font-medium">{t('total')}</th>
                    </tr>
                  </thead>
                  <tbody className="tabular-nums">
                    {orders.map(([client, amount]) => (
                      <tr key={client} className="border-t border-slate-200">
                        <td className="py-2 pe-2">{t(client)}</td>
                        <td className="text-right whitespace-nowrap">{amount}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <p className="text-xs text-slate-600">{t('updated')}</p>
                <p className="border-t border-slate-200 pt-4 text-base">Ёё Йй Дд Жж Щщ · 0О Oо 1Il · № ₽</p>
              </div>
            </section>
          ))}
        </div>
      </div>
    </main>
  )
}

const meta = { title: 'Foundations/Typography', component: Comparison } satisfies Meta<typeof Comparison>
export default meta
type Story = StoryObj<typeof meta>

export const Russian: Story = { args: { locale: 'ru' } }
export const English: Story = { args: { locale: 'en' } }
