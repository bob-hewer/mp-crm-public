import { parsePhoneNumber } from 'react-phone-number-input'
import { z } from 'zod'

export const contactTypes = ['email', 'phone', 'url'] as const
export const contact = z.object({ kind: z.enum(contactTypes), value: z.string(), label: z.string() })
export const contactList = contact.array()
export type ContactValue = z.infer<typeof contact>
export const emptyContact: ContactValue = { kind: 'email', value: '', label: '' }

export function displayPhone(value: string) {
  return parsePhoneNumber(value, { extract: false })?.formatInternational() ?? value
}

export function displayContact({ kind, value, label }: ContactValue, formatPhone = displayPhone) {
  return [kind === 'phone' ? formatPhone(value) : value, label].filter(Boolean).join(' · ')
}
