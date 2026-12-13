import { setupI18n } from '@lingui/core'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState } from 'react'
import './preview-fonts.css'
import en from '../../resources/i18n/en/typography.json'
import ru from '../../resources/i18n/ru/typography.json'
import { fonts } from './preview-fonts'
import { usePreviewTheme } from './preview-theme'

const orders = [
  ['first', '18 120,00 ₽'],
  ['second', '77 495,30 ₽'],
  ['third', '11 111,11 ₽'],
] as const

function Comparison({ locale }: { locale: 'ru' | 'en' }) {
  const { style } = usePreviewTheme(false)
  const [selected, setSelected] = useState<string[]>([])
  const visible = selected.length ? fonts.filter(font => selected.includes(font.name)) : fonts

  // Keep the specimen translations and fonts out of the application bundle.
  const i18n = setupI18n({ locale, messages: { en, ru: ru satisfies typeof en } })
  const t = (id: keyof typeof en) => i18n._(id)

  return (
    <main lang={locale} style={style} className="min-h-screen bg-page p-4 text-content sm:p-8">
      <div className="mx-auto max-w-7xl">
        <h1 className="mb-6 text-2xl font-semibold">{t('title')}</h1>
        <fieldset className="mb-6">
          <legend className="mb-2 text-sm text-neutral-ink">{t('filter')}</legend>
          <div className="flex flex-wrap gap-2">
            {fonts.map(({ name, family }) => (
              <label
                key={name}
                className={`${family} flex cursor-pointer items-center gap-2 rounded-md border border-control-border bg-surface px-3 py-1.5 text-sm has-checked:border-accent has-checked:bg-accent/10`}
              >
                <input
                  type="checkbox" className="accent-accent"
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
              className="cursor-pointer px-2 text-sm text-accent disabled:cursor-default disabled:text-muted"
            >
              {t('reset')}
            </button>
          </div>
        </fieldset>
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {visible.map(({ name, family }) => (
            <section key={name} className="rounded-xl border border-outline bg-surface">
              <h2 className="border-b border-divider px-5 py-4 text-base font-semibold">{name}</h2>
              <div className={`${family} space-y-6 p-5 text-sm`}>
                <div>
                  <h3 className="text-xl font-semibold">{t('heading')}</h3>
                  <p className="mt-2 text-neutral-ink">{t('body')}</p>
                </div>
                <dl>
                  <dt className="text-xs font-medium text-muted">{t('label')}</dt>
                  <dd className="mt-1 text-base">{t('name')}</dd>
                </dl>
                <div className="grid grid-cols-3 divide-x divide-control-border rounded-lg border border-control-border text-center font-medium">
                  <span className="py-2">{t('day')}</span>
                  <span className="bg-elevated py-2">{t('week')}</span>
                  <span className="py-2">{t('month')}</span>
                </div>
                <table className="w-full text-left">
                  <thead className="bg-record-header/60 text-xs text-record-header-ink">
                    <tr>
                      <th className="pb-2 font-medium">{t('client')}</th>
                      <th className="pb-2 text-right font-medium">{t('total')}</th>
                    </tr>
                  </thead>
                  <tbody className="tabular-nums">
                    {orders.map(([client, amount]) => (
                      <tr key={client} className="border-t border-record-divider bg-record-row text-record-ink hover:bg-record-hover/60">
                        <td className="py-2 pe-2">{t(client)}</td>
                        <td className="text-right whitespace-nowrap">{amount}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <p className="text-xs text-muted">{t('updated')}</p>
                <p className="border-t border-divider pt-4 text-base">Ёё Йй Дд Жж Щщ · 0О Oо 1Il · № ₽</p>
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
