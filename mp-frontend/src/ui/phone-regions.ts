import { isSupportedCountry } from 'libphonenumber-js'
import { getCountries, getCountryCallingCode, type Country } from 'react-phone-number-input'
import en from 'react-phone-number-input/locale/en'
import ru from 'react-phone-number-input/locale/ru'

function catalog(locale: string, translations: typeof ru) {
  const regions = new Intl.DisplayNames(locale, { type: 'region', style: 'short', fallback: 'none' })
  const names = { ...translations }
  const codes = getCountries()
  const labels: Record<string, string> = { '': names.ZZ }
  for (const code of codes) {
    const short = regions.of(code)
    if (short && short.length < (names[code]?.length ?? 0)) names[code] = short
    labels[code] = (names[code] ?? short ?? code) + ' +' + getCountryCallingCode(code)
  }
  codes.sort((a, b) => labels[a].localeCompare(labels[b], locale))
  function choices(available: Country[]) {
    return available.length ? available : codes
  }
  return { names, codes, labels, choices }
}

export const phoneRegions = { ru: catalog('ru', ru), en: catalog('en', en) }

export function availableCountry(available: Country[], code: unknown) {
  return typeof code === 'string' && isSupportedCountry(code) && (!available.length || available.includes(code)) ? code : undefined
}
