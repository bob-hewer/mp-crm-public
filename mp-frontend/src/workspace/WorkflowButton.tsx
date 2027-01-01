import type { CSSProperties } from 'react'
import { CatalogIcon } from '../ui/CatalogIcon'
import { colorAccent } from '../ui/catalog-colors'
import { ButtonControl } from '../ui/ActionControls'
import { buttonTone } from '../ui/button-preview'
import { defaultAppearance } from '../ui/control-appearance'
import { Hint } from '../ui/Hint'
import type { WorkflowButton } from './workflow-model'

// Older actions used the short name play and omitted the glyph for default buttons.
export function buttonIcon(button?: WorkflowButton) {
  if (button?.hideIcon) return
  if (button?.icon === 'play') return 'player-play'
  return button?.icon ?? (button && Object.values(button).some(Boolean) ? 'bolt' : 'player-play')
}

export function actionIcon(button?: WorkflowButton) {
  const name = buttonIcon(button)
  return name && <CatalogIcon name={name} />
}

export function actionColor(dark: boolean, button?: WorkflowButton) {
  const color = button?.color
  return color === 'primary' || color === 'secondary' || color === 'neutral' ? color : buttonTone(dark, color)
}

export function LaunchButton({ dark, button, label, onClick, disabled, hint }: {
  dark: boolean; button?: WorkflowButton; label: string; disabled?: boolean; hint?: string; onClick?: () => void
}) {
  const title = button?.label || label
  const color = actionColor(dark, button)
  const role = typeof color === 'string'
  const control = <ButtonControl label={title} iconOnly={button?.iconOnly} leading={actionIcon(button)}
    appearance={{ ...defaultAppearance, dark, tone: role ? 'accent' : color, variant: button?.variant ?? 'outline' }}
    style={role ? { '--color-control-accent': colorAccent(color) } as CSSProperties : undefined}
    focusableWhenDisabled={!!hint} disabled={disabled || !onClick} className={onClick ? undefined : 'data-disabled:opacity-100!'} onClick={onClick} />
  if (hint) return <Hint content={button?.iconOnly ? title + ' · ' + hint : hint} trigger={control} />
  return button?.iconOnly ? <Hint content={title} trigger={control} /> : control
}
