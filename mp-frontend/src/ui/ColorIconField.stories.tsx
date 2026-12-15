import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState } from 'react'
import { ColorIconField, colorIconLabels, type ColorIconValue } from './ColorIconField'
import { FieldSet } from './field-presentation'
import { Showcase } from './Showcase'

function Examples() {
  const [standard, setStandard] = useState<ColorIconValue>({ color: 'rose', icon: 'heart' })
  const [wide, setWide] = useState<ColorIconValue>({ color: 'primary' })
  return <Showcase title={locale => colorIconLabels(locale)('title')}>
    {({ dark, locale }) => {
      const t = colorIconLabels(locale)
      return <FieldSet usage="admin" locale={locale}>
        <div className="grid gap-5 rounded-xl bg-surface p-5">
          {(['icon', 'dot', 'square', 'tinted'] as const).map(marker => (
            <section key={marker} className="grid gap-3 border-divider not-first:border-t not-first:pt-5">
              <h2 className="font-semibold">{t(`${marker}Preview`)}</h2>
              <div className="grid gap-5 sm:grid-cols-3">
                <div className="grid justify-items-start gap-2">
                  <h3 className="text-sm text-muted">{t('standard')}</h3>
                  <ColorIconField {...standard} marker={marker} label={t('standard')} dark={dark} onChange={setStandard} />
                </div>
                <div className="grid justify-items-start gap-2">
                  <h3 className="text-sm text-muted">{t('wide')}</h3>
                  <ColorIconField {...wide} marker={marker} wide label={t('wide')} dark={dark} onChange={setWide} />
                </div>
                <div className="grid justify-items-start gap-2">
                  <h3 className="text-sm text-muted">{t('disabled')}</h3>
                  <ColorIconField disabled marker={marker} label={t('disabled')} dark={dark} color="teal" icon="star-filled" onChange={() => {}} />
                </div>
              </div>
            </section>
          ))}
        </div>
      </FieldSet>
    }}
  </Showcase>
}

const meta = { title: 'Components/Color and icon', component: Examples } satisfies Meta<typeof Examples>
export default meta
type Story = StoryObj<typeof meta>
export const Default: Story = {}
