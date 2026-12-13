import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState } from 'react'
import { usePreviewTheme } from './preview-theme'
import { textStyles as initial, type TextRole as Role } from './typography'
import {
  classes, controlNames, controls, defaultGap, gaps, roles, sizeLabel, sizes, useTypePreview, type Size,
} from './type-preview'

const selectClass = 'mt-1 w-full rounded-md border border-control-border bg-surface p-2 text-sm'

function TypeScale({ locale }: { locale: 'ru' | 'en' }) {
  const { style } = usePreviewTheme(false)
  const [active, setActive] = useState<Role>('body')
  const { t, label, family, draft, gap, changeGap, update, reset, settings, copySettings, copyState } = useTypePreview(locale)
  const samples = (side: 'base' | 'draft', scale: typeof draft) => {
    const text = (role: Role) => classes(role, scale[role])
    return {
      h1: <h1 className={text('h1')}>{t('h1')}</h1>,
      h2: <h2 className={text('h2')}>{t('h2')}</h2>,
      h3: <h3 className={text('h3')}>{t('h3')}</h3>,
      h4: <h4 className={text('h4')}>{t('h4')}</h4>,
      h5: <h5 className={text('h5')}>{t('h5')}</h5>,
      h6: <h6 className={text('h6')}>{t('h6')}</h6>,
      body: <p className={text('body')}>{t('paragraph')}</p>,
      strong: <strong className={`${text('strong')} block`}>{t('important')}</strong>,
      em: <em className={`${text('em')} block`}>{t('note')}</em>,
      code: <code className={`${text('code')} block`}>CRM-2048 / order_id = 1024</code>,
      link: <a href={'#' + side + '-h2'} className={`${text('link')} text-accent hover:text-accent/75`}>{t('action')}</a>,
      small: <small className={`${text('small')} block text-muted`}>{t('time')}</small>,
      numbers: <p className={text('numbers')}>11 111,11 ₽<br />78 904,60 ₽</p>,
      del: <del className={`${text('del')} text-muted`}>{t('old')}</del>,
      mark: <mark className={`${text('mark')} bg-amber-100 text-inherit`}>{t('highlight')}</mark>,
    }
  }
  function chooseRole(role: Role) {
    setActive(role)
    document.getElementById('draft-' + role)?.scrollIntoView({ block: 'center' })
  }

  return (
    <main lang={locale} style={style} className="min-h-screen bg-page p-3 text-content sm:p-6">
      <div className="mx-auto max-w-7xl">
        <header className="flex flex-wrap items-center gap-3">
          <div className="me-auto text-2xl font-semibold">{t('title')} · {family}</div>
          <button className="cursor-pointer rounded-md bg-accent px-3 py-2 text-sm font-medium text-white"
            onClick={copySettings}>
            {t(copyState === 'copied' ? 'copied' : 'copy')}
          </button>
          <button
            className="cursor-pointer text-sm font-medium text-accent hover:underline"
            onClick={reset}
          >
            {t('reset')}
          </button>
        </header>
        {copyState === 'manual' && (
          <label className="mt-3 block text-sm">
            {t('manual')}
            <textarea readOnly value={settings} rows={6} onFocus={event => event.target.select()}
              className="mt-1 w-full rounded-md border border-control-border bg-surface p-2 font-mono text-xs" />
          </label>
        )}
        <p className="mt-2 text-sm text-muted">{t('hint')}</p>
        <div className="top-0 z-10 grid grid-cols-2 gap-3 bg-page py-4 text-xs font-medium sm:grid-cols-4 [@media(min-height:700px)]:sticky xl:grid-cols-7">
          <label className="col-span-2">{t('role')}
            <select className={selectClass} value={active} onChange={event => chooseRole(event.target.value as Role)}>
              {roles.map(role => <option key={role} value={role}>{label(role)}</option>)}
            </select>
          </label>
          <label>{t('size')}
            <select className={selectClass} value={draft[active].size} onChange={event => update(active, 'size', event.target.value)}>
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
                onChange={event => key === 'gap'
                  ? changeGap(event.target.value)
                  : update(active, key, event.target.value)}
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
            const examples = samples(side, scale)
            return (
              <section key={side} className="min-w-0 rounded-xl border border-outline bg-surface p-4 last:order-first sm:p-6 md:last:order-none">
                <div className="mb-4 border-b border-divider pb-3 font-semibold">{t(side)}</div>
                <div className={`grid ${gaps[editable ? gap : defaultGap]}`}>
                  {roles.map(role => {
                    const value = scale[role]
                    const selected = role === active
                    return (
                      <div key={role} id={side + '-' + role}
                        className={`min-w-0 scroll-mt-80 sm:scroll-mt-48 rounded-sm ${selected ? 'bg-accent/10 ring-4 ring-accent/10' : ''}`}>
                        <div className="mb-1 flex flex-wrap items-baseline gap-x-3 text-xs font-medium text-muted">
                          {editable ? (
                            <button className="cursor-pointer text-accent hover:underline"
                              aria-pressed={selected} onClick={() => chooseRole(role)}>
                              {label(role)}
                            </button>
                          ) : label(role)}
                          <span className="font-mono">{sizeLabel(value.size)} / {value.leading} · {value.weight}</span>
                        </div>
                        <div className="wrap-anywhere">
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
