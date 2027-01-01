import { useCallback, useState } from 'react'
import { IconPlus, IconRefresh } from '@tabler/icons-react'
import { ButtonControl } from '../ui/ActionControls'
import { ActionMenu } from '../ui/ActionMenu'
import { MoreButton } from '../ui/MoreButton'
import { useIntegrationLabels } from './Memberships'

export function IntegrationCommands({ dark, disabled, reload, label, create }: {
  dark: boolean
  disabled: boolean
  reload: () => void
  label: string
  create?: () => void
}) {
  const { action, primary, t } = useIntegrationLabels(dark)
  const [width, resize] = useState(Infinity)
  const observe = useCallback((element: HTMLElement | null) => {
    if (!element) return
    const observer = new ResizeObserver(([entry]) => resize(entry.contentRect.width))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  return <header ref={observe} className="flex min-w-0 items-center justify-end gap-2">
    {create && width < 288 ? <ActionMenu label={t('more')} appearance={action} ellipsis
      trigger={<MoreButton aria-label={t('more')} />}
      items={[{ id: 'refresh', label: t('reload'), icon: <IconRefresh />, onClick: reload, disabled }]} /> :
      <ButtonControl label={t('reload')} iconOnly appearance={action} leading={<IconRefresh />} onClick={reload} disabled={disabled} />}
    {create && <ButtonControl label={label} leading={<IconPlus />} appearance={primary} iconOnly={width < 208} onClick={create} />}
  </header>
}
