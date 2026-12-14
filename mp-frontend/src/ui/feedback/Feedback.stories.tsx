import { Field } from '@base-ui/react/field'
import { Radio } from '@base-ui/react/radio'
import { RadioGroup } from '@base-ui/react/radio-group'
import type { Meta, StoryObj } from '@storybook/react-vite'
import {
  IconArchive, IconArrowDown, IconArrowDownLeft, IconArrowDownRight, IconArrowUp, IconArrowUpLeft, IconArrowUpRight,
  IconBell, IconCircleCheck, IconHelpCircle, IconHistory, IconInfoCircle,
  IconRefresh, IconTrash, IconZoomCheck,
} from '@tabler/icons-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useForm } from 'react-hook-form'
import { ButtonControl, InputControl } from '../ActionControls'
import { FieldControlHelp, FieldHelp } from '../FieldActions'
import { Hint } from '../Hint'
import { Showcase } from '../Showcase'
import { SwitchControl } from '../ValueControls'
import { buttonTone } from '../button-preview'
import { defaultAppearance } from '../control-appearance'
import { textClasses } from '../typography'
import {
  Alert, MessageDialog, MessagePopover,
  NotificationProvider, useNotification, type MessageTone, type NotificationPosition,
} from './Feedback'
import { describeIssue, feedbackLabels, messages, type FeedbackLabels } from './messages'
import { checkInput, requiredState, type EditorField } from './validation'

const panel = 'min-w-0 rounded-lg border-card border-outline bg-surface p-4'
const layout = 'grid min-w-0 grid-cols-1 items-start gap-3 lg:grid-cols-2'
const heading = textClasses('h5')
const { border, radius } = defaultAppearance
type Preview = { t: FeedbackLabels; dark: boolean }

const tones = ['info', 'success', 'warning', 'error'] as const
const palettes = { info: 'blue', success: 'emerald', warning: 'amber', error: 'red' } as const
function sample(t: FeedbackLabels, tone: MessageTone) {
  return { tone, title: t(`${tone}Title`), description: t(`${tone}Description`) }
}

function Alerts({ t, dark }: Preview) {
  const [hidden, setHidden] = useState<MessageTone[]>([])
  return (
    <section className={panel}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className={heading}>{t('alerts')}</h2>
        <ButtonControl label={t('restore')} leading={<IconRefresh />} disabled={!hidden.length}
          appearance={{ dark, border, radius, tone: 'content', variant: 'ghost' }} onClick={() => setHidden([])} />
      </div>
      <div className="grid gap-2">
        {tones.filter(tone => !hidden.includes(tone)).map(tone => (
          <Alert key={tone} {...sample(t, tone)} dark={dark}
            dismiss={{ label: t('close'), onClick: () => setHidden([...hidden, tone]) }} />
        ))}
        {hidden.length === tones.length && <p role="status" className="text-sm text-muted">{t('dismissed')}</p>}
      </div>
    </section>
  )
}

const placements = [
  ['topLeft', 'left', IconArrowUpLeft], ['topCenter', 'center', IconArrowUp], ['topRight', 'right', IconArrowUpRight],
  ['bottomLeft', 'left', IconArrowDownLeft], ['bottomCenter', 'center', IconArrowDown], ['bottomRight', 'right', IconArrowDownRight],
] as const

function ToastExamples({ t, dark, position, changePosition }: Preview & {
  position: NotificationPosition
  changePosition: (position: NotificationPosition) => void
}) {
  const [persistent, setPersistent] = useState(false)
  const notify = useNotification()
  return (
    <section className={panel}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className={heading}>{t('notifications')}</h2>
        <div>
          <SwitchControl label={t('persist')} checked={persistent} onCheckedChange={setPersistent}
            appearance={{ ...defaultAppearance, dark, size: 'sm', fontSize: 'sm', variant: 'none' }} />
        </div>
      </div>
      <p className="mb-1 text-sm text-muted">{t('position')}</p>
      <RadioGroup<NotificationPosition> value={position} onValueChange={changePosition} aria-label={t('position')}
        className="mb-4 grid grid-cols-3 gap-1">
        {placements.map(([placement, label, Direction]) => (
          <Radio.Root key={placement} value={placement} nativeButton aria-label={t(placement)}
            render={<button type="button" />}
            className="inline-flex h-control-sm w-fit cursor-pointer items-center gap-1 text-sm data-checked:text-accent data-checked:underline focus-visible:outline-1">
            <Direction aria-hidden className="size-icon-sm" />{t(label)}
          </Radio.Root>
        ))}
      </RadioGroup>
      <div role="group" aria-label={t('showToast')} className="flex flex-wrap gap-2">
        {tones.map(tone => <ButtonControl key={tone} label={t(tone)} leading={<IconBell />}
          appearance={{ dark, border, radius, variant: 'subtle', tone: buttonTone(dark, palettes[tone]) }}
          onClick={() => notify({ ...sample(t, tone), persistent })} />)}
      </div>
    </section>
  )
}

function Dialogs({ t, dark }: Preview) {
  const [dialog, open] = useState<'confirm' | 'discard' | 'info'>()
  const notify = useNotification()
  const button = { dark, border, radius, tone: 'content', variant: 'subtle' } as const
  const confirm = () => {
    if (dialog !== 'info') notify({ title: t(dialog === 'confirm' ? 'confirmed' : 'discarded'), tone: 'success' })
    open(undefined)
  }
  return (
    <section className={panel}>
      <h2 className={`mb-3 ${heading}`}>{t('dialogs')}</h2>
      <div className="flex flex-wrap gap-2">
        <ButtonControl label={t('info')} leading={<IconInfoCircle />} appearance={button} onClick={() => open('info')} />
        <ButtonControl label={t('confirm')} leading={<IconArchive />} appearance={button} onClick={() => open('confirm')} />
        <ButtonControl label={t('discard')} leading={<IconTrash />} appearance={{ ...button, tone: buttonTone(dark, 'red') }}
          onClick={() => open('discard')} />
      </div>
      <div className="mt-3 flex flex-wrap gap-2 border-t-rule border-divider pt-3">
        <MessagePopover title={t('popoverTitle')} description={t('popoverBody')}
          trigger={<ButtonControl label={t('detail')} leading={<IconHistory />} appearance={button} />} />
        <Hint content={t('hintContent')}
          trigger={<ButtonControl label={t('hint')} className="cursor-default!" leading={<IconHelpCircle />} appearance={button} />} />
      </div>
      {dialog && (
        <MessageDialog dark={dark} open onClose={() => open(undefined)}
          tone={dialog === 'discard' ? 'error' : dialog === 'confirm' ? 'warning' : 'info'}
          title={t(`${dialog}Title`)} description={t(`${dialog}Description`)}
          cancelLabel={dialog === 'info' ? undefined : t('cancel')}
          confirm={{ label: t(dialog === 'info' ? 'ok' : dialog === 'discard' ? 'delete' : 'archive'), onClick: confirm }} />
      )}
    </section>
  )
}

const schema = {
  name: { type: 'short_text', settings: { required: true, minLength: 3, maxLength: 64 } },
  quantity: { type: 'integer', settings: { required: true, min: 1, max: 500 } },
  price: { type: 'decimal', settings: { required: true, min: '0.01', precision: 2 } },
  url: { type: 'url' },
  email: { type: 'email', rules: { required: [{ field: 'send', op: 'eq', value: true }] } },
} satisfies Record<string, EditorField>
type Key = keyof typeof schema
type Invoice = Record<Key, string> & { send: boolean }

function ValidationForm({ t, dark }: Preview) {
  const notify = useNotification()
  const { handleSubmit, register, formState, reset, setValue, watch, trigger } = useForm<Invoice>({
    defaultValues: { name: t('sampleName'), price: '', quantity: '1', send: true, email: '', url: '' },
    mode: 'onSubmit', reValidateMode: 'onChange',
  })
  const send = watch('send')
  // React Hook Form retains the localized error string until its next validation.
  const previousLabels = useRef(t)
  const { isSubmitted } = formState
  useEffect(() => {
    if (previousLabels.current !== t && isSubmitted) void trigger()
    previousLabels.current = t
  }, [t, isSubmitted, trigger])
  function entry(name: Key) {
    const field = schema[name]
    const error = formState.errors[name]
    const required = requiredState(field, { send })
    const rules = register(name, {
      validate: (input, row) => {
        const result = checkInput(field, input, row)
        if (result.status === 'ok') return true
        return result.status === 'unresolved' ? t('unchecked') : describeIssue(result, t)
      },
    })
    return (
      <Field.Root invalid={!!error} className="min-w-0">
        <div className={`flex items-center justify-between gap-1 px-inset-md text-muted ${textClasses('small')}`}>
          <Field.Label>{t(name)}{required && <span aria-hidden className="ms-1">*</span>}</Field.Label>
          <FieldControlHelp description={name === 'email' || name === 'url' ? undefined : t(`${name}Hint`)} issue={error?.message} />
        </div>
        <InputControl label={t(name)} {...rules} aria-required={required}
          inputMode={name === 'price' ? 'decimal' : name === 'quantity' ? 'numeric' : name === 'email' || name === 'url' ? name : 'text'}
          appearance={{ ...defaultAppearance, dark, border: error ? { ...border, tone: buttonTone(dark, 'red') } : border }} />
      </Field.Root>
    )
  }
  return (
    <form noValidate className={panel} onSubmit={handleSubmit(values => {
      reset(values)
      notify({ tone: 'success', title: t('saved'), description: t('preview') })
    })}>
      <h2 className={heading}>{t('invoice')}</h2>
      <p className="mt-1 mb-4 text-sm text-muted">{t('invoiceHint')}</p>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="sm:col-span-2">{entry('name')}</div>
        {entry('quantity')}
        {entry('price')}
        <div className="sm:col-span-2">{entry('url')}</div>
        <div className="grid gap-1 sm:col-span-2">
          <SwitchControl label={t('send')} checked={send} onCheckedChange={value => {
            setValue('send', value)
            if (isSubmitted) void trigger('email')
          }} appearance={{ ...defaultAppearance, dark, variant: 'none' }} />
          {entry('email')}
        </div>
      </div>
      <div className="mt-4 flex flex-wrap justify-end gap-2 border-t-rule border-divider pt-3">
        <ButtonControl label={t('reset')} leading={<IconRefresh />} appearance={{ dark, border, radius, tone: 'content', variant: 'ghost' }}
          onClick={() => reset()} />
        <ButtonControl type="submit" label={t('testSave')} leading={<IconCircleCheck />} appearance={{ dark, border, radius, variant: 'solid' }} />
      </div>
    </form>
  )
}

function Diagnostics({ t }: Preview) {
  const examples = [
    { label: 'visibleRule', message: describeIssue({ code: 'invalid_when', params: { message: t('customRule') } }, t) },
    { label: 'privateRule', message: describeIssue({ code: 'invalid_value' }, t) },
    { label: 'rowIssue', message: describeIssue({ code: 'invalid_phone' }, t) },
    { label: 'staleValue', message: t('staleWarning') },
  ] as const
  return (
    <section className={panel}>
      <h2 className={heading}>{t('messages')}</h2>
      <dl className="divide-y divide-divider">
        {examples.map(({ label, message }) => (
          <div className="flex items-center justify-between gap-2 py-3 last:pb-0" key={label}>
            <dt className={textClasses('strong', 'sm')}>{t(label)}</dt>
            <dd className="flex">{label === 'staleValue' ? <FieldHelp pinMessage={false} warning={message} /> : <FieldHelp pinMessage={false} issue={message} />}</dd>
          </div>
        ))}
      </dl>
    </section>
  )
}

type Mode = 'all' | 'validation' | 'messages'

function Gallery({ dark, locale, mode }: { dark: boolean; locale: keyof typeof messages; mode: Mode }) {
  const t = useMemo(() => feedbackLabels(locale), [locale])
  const props = { dark, t }
  const [position, setPosition] = useState<NotificationPosition>('bottomRight')
  return (
    <NotificationProvider label={t('notifications')} closeLabel={t('close')} dark={dark} position={position}>
      <div className="grid min-w-0 gap-4">
        {mode !== 'validation' && (
          <div className={layout}>
            <Alerts {...props} />
            <div className="grid min-w-0 gap-3">
              <ToastExamples {...props} position={position} changePosition={setPosition} />
              <Dialogs {...props} />
            </div>
          </div>
        )}
        {mode !== 'messages' && (
          <section>
            {mode === 'all' && <h2 className={`mb-2 flex items-center gap-2 ${textClasses('h5')}`}>
              <IconZoomCheck aria-hidden className="size-icon-lg text-muted" />{t('validation')}
            </h2>}
            <div className={layout}>
              <ValidationForm {...props} />
              <Diagnostics {...props} />
            </div>
          </section>
        )}
      </div>
    </NotificationProvider>
  )
}

function Feedback({ mode }: { mode: Mode }) {
  return (
    <Showcase title={locale => messages[locale][mode === 'validation' ? 'validation' : 'title']}>
      {view => <Gallery {...view} mode={mode} />}
    </Showcase>
  )
}

const meta = { title: 'Components/Feedback', component: Feedback } satisfies Meta<typeof Feedback>
export default meta
type Story = StoryObj<typeof meta>
export const Default: Story = { args: { mode: 'all' } }
export const Messages: Story = { args: { mode: 'messages' } }
export const Validation: Story = { args: { mode: 'validation' } }
