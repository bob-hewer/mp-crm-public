import { AsYouType } from 'libphonenumber-js'
import { parsePhoneNumber } from 'react-phone-number-input'
import { z } from 'zod'

export const contactTypes = ['email', 'phone', 'url'] as const
export const contact = z.object({ kind: z.enum(contactTypes), value: z.string(), label: z.string() })
export const contactList = contact.array()
export type ContactValue = z.infer<typeof contact>
export const emptyContact: ContactValue = { kind: 'email', value: '', label: '' }

// A calling code such as +7 can be known before a country is identifiable.
export function phonePrefix(number: string) {
  const parser = new AsYouType()
  parser.input(number)
  const code = parser.getCallingCode()
  return code ? '+' + code : ''
}

export function emptyPhone(value: string) {
  const number = value.trim()
  return !number || number === phonePrefix(number)
}

export function displayPhone(value: string) {
  if (emptyPhone(value)) return ''
  const phone = parsePhoneNumber(value, { extract: false })
  return phone?.isPossible() ? phone.formatInternational() : value
}

export const urlPrefix = /^\p{White_Space}*([a-z][a-z0-9+.-]*:\/\/)/iu

export function displayUrl(value: string) {
  return value.replace(urlPrefix, '').trim() ? value : ''
}

export function displayContact({ kind, value, label }: ContactValue, formatPhone = displayPhone) {
  const address = kind === 'phone' ? formatPhone(value) : kind === 'url' ? displayUrl(value) : value
  return [address, label].filter(Boolean).join(' · ')
}
