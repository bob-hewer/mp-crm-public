import {
  IconBolt, IconCheck, IconClock, IconCopy, IconEdit, IconFile, IconFlag, IconMail, IconPlayerPlay,
  IconSend, IconStar, IconUser,
} from '@tabler/icons-react'
import { ButtonControl } from '../ui/ActionControls'
import { buttonTone } from '../ui/button-preview'
import { defaultAppearance } from '../ui/control-appearance'
import { Hint } from '../ui/Hint'
import type { WorkflowButton } from './workflow-model'

const icons = {
  bolt: IconBolt, play: IconPlayerPlay, check: IconCheck, send: IconSend, edit: IconEdit, copy: IconCopy,
  clock: IconClock, mail: IconMail, file: IconFile, user: IconUser, star: IconStar, flag: IconFlag,
}

// A zero-valued button is omitted by the server. Match its conventional
// play glyph in the preview, including after clearing the last setting.
export function buttonIcon(button?: WorkflowButton) {
  return button?.icon ?? (button && Object.values(button).some(Boolean) ? 'bolt' : 'play')
}

export function ActionIcon({ button }: { button?: WorkflowButton }) {
  const Icon = icons[buttonIcon(button)]
  return <Icon />
}

export function LaunchButton({ dark, button, label, onClick, disabled, hint }: {
  dark: boolean; button?: WorkflowButton; label: string; disabled?: boolean; hint?: string; onClick?: () => void
}) {
  const title = button?.label || label
  const control = <ButtonControl label={title} iconOnly={button?.iconOnly} leading={<ActionIcon button={button} />}
    appearance={{ ...defaultAppearance, dark, tone: buttonTone(dark, button?.color), variant: button?.variant ?? 'outline' }}
    focusableWhenDisabled={!!hint} disabled={disabled || !onClick} className={onClick ? undefined : 'data-disabled:opacity-100!'} onClick={onClick} />
  if (hint) return <Hint content={button?.iconOnly ? title + ' · ' + hint : hint} trigger={control} />
  return button?.iconOnly ? <Hint content={title} trigger={control} /> : control
}
