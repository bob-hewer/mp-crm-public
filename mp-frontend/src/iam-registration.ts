// Mirror the public checks from Go IAM's NormalizeLogin and HashPassword.
// The server owns IDNA round trips, uniqueness and invitation matching.
const username = /^[a-z][a-z0-9._]*$/
const emailAtom = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+$/
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const reserved = new Set(['arpa', 'invalid', 'local', 'localhost', 'onion', 'test'])

function loginProblem(raw: string, kind: 'username' | 'email' | 'either' = 'either') {
  const name = raw.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '')
  const ascii = /^\p{ASCII}+$/u.test(name)
  if (kind === 'email' && !name.includes('@')) return 'auth.emailRules'
  if (kind === 'username' || !name.includes('@')) {
    if (name.length < 8 || name.length > 254) return 'auth.usernameLength'
    if (!/^[a-z]/i.test(name)) return 'auth.usernameStart'
    return ascii && username.test(name.toLowerCase()) ? undefined : 'auth.usernameRules'
  }
  if (!ascii || name.length > 254) return 'auth.emailRules'
  const normalized = name.toLowerCase()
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

export function passwordProblem(password: string) {
  // Native minlength counts UTF-16 code units. Go counts Unicode code points.
  let length = 0
  for (const character of password) {
    if (/\p{Surrogate}/u.test(character)) return 'auth.passwordEncoding'
    if (++length > 1024) return 'auth.passwordLong'
  }
  if (length < 14) return 'auth.passwordShort'
}

export type RegistrationProfile = { name: string; email: string }

function nameProblem(value: string) {
  const name = value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '')
  if (!name) return 'auth.required'
  if (/[\p{Control}\p{Surrogate}]/u.test(value)) return 'auth.nameInvalid'
  if (Array.from(name).length > 255) return 'auth.nameLong'
}

export function registrationProblems(login: string, password: string, profile?: RegistrationProfile) {
  return {
    name: profile && nameProblem(profile.name),
    email: profile && (profile.email ? loginProblem(profile.email, 'email') : 'auth.required'),
    login: loginProblem(login, profile ? 'username' : 'either'),
    password: passwordProblem(password),
  }
}
