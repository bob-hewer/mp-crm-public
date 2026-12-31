import { installationMessage } from '../i18n'

// Pin the codes from Intl.supportedValuesOf('currency') so different browser
// releases offer the same list. Only the labels depend on the user's locale.
export const currencyCodes = `
AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB BRL BSD BTN BWP BYN BZD
CAD CDF CHF CLP CNY COP CRC CUC CUP CVE CZK DJF DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP
GMD GNF GTQ GYD HKD HNL HRK HTG HUF IDR ILS INR IQD IRR ISK JMD JOD JPY KES KGS KHR KMF KPW KRW KWD
KYD KZT LAK LBP LKR LRD LSL LYD MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO
NOK NPR NZD OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD RUB RWF SAR SBD SCR SDG SEK SGD SHP SLE SLL
SOS SRD SSP STN SVC SYP SZL THB TJS TMT TND TOP TRY TTD TWD TZS UAH UGX USD UYU UZS VES VND VUV WST
XAF XCD XCG XDR XOF XPF XSU YER ZAR ZMW ZWG ZWL
`.trim().split(/\s+/)

export function currencyChoices(available: string[]) {
  return available.length ? available : currencyCodes
}

export function currencySymbol(unit: string, locale: string) {
  if (!/^[A-Z]{3}$/.test(unit)) return unit
  const format = new Intl.NumberFormat(locale, { style: 'currency', currency: unit, currencyDisplay: 'narrowSymbol' })
  return format.formatToParts(0).find(part => part.type === 'currency')?.value ?? unit
}

const symbols = new Map<string, Record<string, string>>()

export function currencyLabels(locale: string) {
  const language = locale === 'ru' ? 'ru' : 'en'
  let cached = symbols.get(language)
  if (!cached) {
    cached = Object.fromEntries(currencyCodes.map(code => [code, currencySymbol(code, language)]))
    symbols.set(language, cached)
  }
  return Object.fromEntries(currencyCodes.map(code => [
    code, installationMessage(language, { key: 'currency.' + code }) + ' · ' + code + ' · ' + cached[code],
  ]))
}
