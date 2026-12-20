import { IconBrandGithub, IconHistory, IconLicense, IconX } from '@tabler/icons-react'
import { useState } from 'react'
import { version } from '../../../package.json'
import { ButtonControl, dialogSecondary } from '../ActionControls'
import { Modal } from '../Modal'
import { ShellAction } from './ShellChrome'
import type { ShellLabels } from './shell-labels'

const repository = 'https://github.com/bob-hewer/mp-crm-public'
const links = [
  { label: 'github', icon: IconBrandGithub, href: repository },
  { label: 'changelog', icon: IconHistory, href: repository + '/blob/main/CHANGELOG.md' },
  { label: 'license', icon: IconLicense, href: repository + '/blob/main/LICENSE' },
] as const

export function AboutAction({ t, dark }: { t: ShellLabels; dark: boolean }) {
  const [open, setOpen] = useState(false)
  const close = () => setOpen(false)
  const [brand] = t('brand').split(' ')
  return <>
    <ShellAction action="help" t={t} onClick={() => setOpen(true)} />
    <Modal open={open} title={t('help')} initialFocus="dialog" onClose={close}>
      <section className="relative flex min-h-0 max-h-full w-[min(34.5rem,100dvw-1.375rem)] min-w-0 max-w-full flex-col items-center
        overflow-auto px-3 pt-9 pb-3.5 text-center sm:px-7.5 sm:pt-8.5 sm:pb-3.75">
        <div className="absolute end-0.75 top-0.75">
          <ButtonControl label={t('close')} appearance={{ ...dialogSecondary(dark, 'sm'), variant: 'ghost' }}
            iconOnly leading={<IconX />} onClick={close} />
        </div>
        <h2 className="text-4xl leading-[1.12] font-black tracking-tighter sm:text-5xl">
          <span className="text-role-primary">{brand}</span>{t('brand').slice(brand.length)}
        </h2>
        <p className="mt-4.25 mb-5 max-w-118 text-sm leading-[1.55] font-medium text-balance sm:text-base">
          {t('aboutDescription')}
        </p>
        <p className="text-sm leading-normal wrap-anywhere text-muted">{t('applicationVersion')}{' '}
          <strong className="ms-1 text-content">{version}</strong>
          {import.meta.env.MODE !== 'release' && <span className="max-sm:block">
            <span className="max-sm:hidden"> · </span>{t('localBuild')}
          </span>}
        </p>
        <nav aria-label={t('projectLinks')}
          className="mt-5.25 flex w-full flex-wrap items-center justify-center gap-x-3.5 gap-y-2.5 border-t border-divider
            pt-4.25 text-13px sm:gap-x-5.5 sm:text-sm">
          {links.map(({ label, icon: Icon, href }) => <a key={label} href={href} target="_blank" rel="noopener noreferrer"
            className="crm-link inline-flex items-center gap-1.5 whitespace-nowrap">
            <Icon aria-hidden className="hidden size-4.5 sm:block" stroke={1.8} />{t(label)}
          </a>)}
        </nav>
      </section>
    </Modal>
  </>
}
