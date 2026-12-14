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

export function ActionIcon({ button }: { button?: WorkflowButton }) {
  const Icon = icons[button?.icon ?? (button ? 'bolt' : 'play')]
  return <Icon />
}

export function LaunchButton({ dark, button, label, onClick, disabled }: {
  dark: boolean; button?: WorkflowButton; label: string; disabled?: boolean; onClick?: () => void
}) {
  const title = button?.label || label
  const control = <ButtonControl label={title} iconOnly={button?.iconOnly} leading={<ActionIcon button={button} />}
    appearance={{ ...defaultAppearance, dark, tone: buttonTone(dark, button?.color), variant: button?.variant ?? 'outline' }}
    disabled={disabled} onClick={onClick} />
  return button?.iconOnly ? <Hint content={title} trigger={control} /> : control
}
