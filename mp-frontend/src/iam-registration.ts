// Mirror the public checks from Go IAM's NormalizeLogin and HashPassword.
// The server owns IDNA round trips, uniqueness and invitation matching.
const username = /^[a-z][a-z0-9._]{7,253}$/
const emailAtom = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+$/
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const reserved = new Set(['arpa', 'invalid', 'local', 'localhost', 'onion', 'test'])

function loginProblem(raw: string) {
  const name = raw.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '')
  if (name.length > 254 || !/^\p{ASCII}+$/u.test(name)) {
    return name.includes('@') ? 'auth.emailRules' : 'auth.usernameRules'
  }
  const normalized = name.toLowerCase()
  if (!normalized.includes('@')) return username.test(normalized) ? undefined : 'auth.usernameRules'
  const [local, domain, extra] = normalized.split('@')
  if (extra !== undefined || !local.split('.').every(part => emailAtom.test(part))) return 'auth.emailRules'
  const parts = domain.split('.')
  const suffix = parts[parts.length - 1]
  if (parts.length < 2 || !/^[a-z]{2,63}$/.test(suffix) || reserved.has(suffix)) return 'auth.emailRules'
  for (const part of parts) {
    if (!label.test(part)) return 'auth.emailRules'
    // The reserved double hyphen requires a Punycode label. One character
    // after xn-- cannot encode a valid IDNA label, even if URL accepts it.
    if (part.slice(2, 4) === '--' && (!part.startsWith('xn--') || part.length < 6)) return 'auth.emailRules'
  }
  if (domain.includes('xn--') && !URL.canParse('https://' + domain)) return 'auth.emailRules'
}

function passwordProblem(password: string) {
  // Native minlength counts UTF-16 code units. Go counts Unicode code points.
  let length = 0
  for (const character of password) {
    if (/\p{Surrogate}/u.test(character)) return 'auth.passwordEncoding'
    if (++length > 1024) return 'auth.passwordLong'
  }
  if (length < 14) return 'auth.passwordShort'
}

export function registrationProblems(login: string, password: string) {
  return { login: loginProblem(login), password: passwordProblem(password) }
}
