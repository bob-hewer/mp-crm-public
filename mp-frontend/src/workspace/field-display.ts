import { installationMessage } from '../i18n'
import { useInputLabels } from './input-labels'
import { format } from 'date-fns'
import { enUS, ru } from 'date-fns/locale'
import { parsePhoneNumberFromString } from 'libphonenumber-js'
import { useContext } from 'react'
import { Temporal } from 'temporal-polyfill'
import type { RecordValues } from '../records'
import { availableCountry } from '../ui/phone-regions'
import { calendarFormats } from '../ui/calendar-values'
import { contact, contactList, displayContact, displayUrl, emptyPhone } from '../ui/contact-value'
import { PreferencesContext, phoneFormats, type PhoneDefaults } from './preferences'
import { scheduleText } from './schedule'
import { display, type FieldInfo } from './schema'

export function phoneText(raw: string, style: PhoneDefaults['displayFormat']) {
  if (emptyPhone(raw)) return ''
  const number = parsePhoneNumberFromString(raw, { extract: false })
  if (!number?.isValid()) return raw
  if (style === 'compact') return number.number
  const prefix = '+' + number.countryCallingCode
  const groups = number.formatInternational().slice(prefix.length).split(/\D+/).filter(Boolean)
  const national = style === 'national' ? number.formatNational({ nationalPrefix: false }) :
    style === 'parentheses' && groups.length > 1 ? '(' + groups[0] + ') ' + groups.slice(1).join('-') : groups.join(' ')
  return prefix + ' ' + national
}

function phoneFormatter(field: FieldInfo, fallback: PhoneDefaults['displayFormat']) {
  const style = phoneFormats.find(value => value === field.settings?.displayFormat) ?? fallback
  return (value: string) => phoneText(value, style)
}

export function usePhoneFormat(field: FieldInfo) {
  return phoneFormatter(field, useContext(PreferencesContext).displayFormat)
}

export function localDateTime(value: string, zone: string) {
  return Temporal.Instant.from(value).toZonedDateTimeISO(zone).toPlainDateTime().toString({ smallestUnit: 'minute' }).replace('T', ' ')
}

// System timestamps and calculated dates can share the same storage and
// display contract while keeping their own metadata type.
function temporalKind(field: FieldInfo) {
  const component = field.component ?? field.type
  if (component === 'date' || component === 'datetime') return component
  if (!field.multiple && !field.relation && field.attributes.length === 1) {
    const kind = field.attributes[0].kind
    if (kind === 'date' || kind === 'datetime') return kind
  }
}

export function dateText(raw: string, field: FieldInfo, locale: 'ru' | 'en', zone: string) {
  try {
    const local = temporalKind(field) === 'datetime' ? localDateTime(raw, zone) : Temporal.PlainDate.from(raw).toString()
    if (field.settings?.relativeDisplay) {
      const day = Temporal.PlainDate.from(local.slice(0, 10))
      const delta = Temporal.Now.plainDateISO(zone).until(day).days
      if (Math.abs(delta) <= 1) return installationMessage(locale, { key: ['crm.relativePast', 'crm.relativeNow', 'crm.relativeNext'][delta + 1] }) + local.slice(10)
    }
    const pattern = field.settings?.displayFormat
    if (typeof pattern === 'string' && pattern.length && pattern.length <= 80) {
      try { return format(new Date(local.replace(' ', 'T') + (local.length === 10 ? 'T00:00' : '')), pattern, { locale: locale === 'ru' ? ru : enUS }) }
      catch { /* Invalid formats fall back to the localized date. */ }
    }
    return calendarFormats[locale].display(local)
  } catch { return raw }
}

export function readContact(field: FieldInfo, values: RecordValues) {
  const roles = Object.fromEntries(field.attributes.map(({ role, key }) => [role, values[key]]))
  return contact.safeParse({ ...roles, label: roles.label ?? '' }).data
}

export function useFieldDisplay(language?: 'ru' | 'en'): typeof display {
  const { t, locale } = useInputLabels(language)
  const preferences = useContext(PreferencesContext)
  return (field, values, name) => {
    if (field.schedule) return scheduleText(field.schedule, values, locale, preferences.timeZone)
    const type = field.component ?? field.type
    const formatPhone = phoneFormatter(field, preferences.displayFormat)
    if (type === 'contact') {
      const item = readContact(field, values)
      if (item) return displayContact(item, formatPhone)
      // Partial projections may expose only the value or the label.
      return display({ ...field, attributes: field.attributes.filter(attr => attr.role !== 'kind') }, values, name)
    }
    if (type === 'multi_contact' && name) {
      const items = contactList.safeParse(values[name]).data
      if (items) return items.map(item => displayContact(item, formatPhone)).filter(Boolean).join(', ')
    }
    const raw = display(field, values, name)
    if (!raw) return raw
    if (field.type === 'boolean' && (raw === 'false' || raw === 'true')) return t(raw === 'true' ? 'yes' : 'no')
    if (type === 'phone' || type === 'multi_phone') return raw.split(', ').map(formatPhone).filter(Boolean).join(', ')
    if (type === 'url') return displayUrl(raw)
    if (type === 'multi_url' && name) {
      const entries = values[name]
      if (Array.isArray(entries)) return entries.map(item => typeof item === 'string' && displayUrl(item)).filter(Boolean).join(', ')
    }
    if (temporalKind(field)) {
      return dateText(raw, field, locale, preferences.timeZone)
    }
    return raw
  }
}

export function usePhoneRegions(field?: FieldInfo) {
  const { defaultCountry, availableCountries } = useContext(PreferencesContext)
  return { availableCountries, defaultCountry: availableCountry(availableCountries, field?.settings?.defaultCountry) ?? defaultCountry }
}
