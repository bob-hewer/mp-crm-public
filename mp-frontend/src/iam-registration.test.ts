import { expect, it } from 'vitest'
import { loginProblem, passwordProblem, registrationProblems } from './iam-registration'

// Include Go IAM TestPasswordAndLoginPolicy examples and exercise the length
// boundaries that cannot be represented by native UTF-16 minlength/maxlength.
it('accepts supported usernames, addresses and surrounding login whitespace', () => {
  for (const login of ['First.User', 'a_123456', 'x'.repeat(254), ' Admin@Example.COM ', ' USER@XN--BCHER-KVA.Example.COM ']) {
    expect(loginProblem(login), login).toBeUndefined()
  }
})

it('rejects invalid names, malformed email domains and reserved suffixes', () => {
  for (const login of [
    'owner', '12345678', 'x'.repeat(255), 'too-short', 'я@example.com', 'a@@example.com',
    'u@ab--cd.example.com', 'u@xn--a.example.com', 'a..b@example.com', 'a@-example.com',
    ...['arpa', 'invalid', 'local', 'localhost', 'onion', 'TEST'].map(suffix => 'qa@example.' + suffix),
  ]) {
    expect(loginProblem(login), login).toBeDefined()
  }
})

it('counts code points in a new password without trimming or accepting unpaired surrogates', () => {
  for (const password of ['Ш'.repeat(13) + ' ', '😀'.repeat(14), '😀'.repeat(1024)]) {
    expect(passwordProblem(password)).toBeUndefined()
  }
  for (const password of ['pw', '😀'.repeat(13), 'x'.repeat(1025), 'x'.repeat(13) + '\ud800']) {
    expect(passwordProblem(password)).toBeDefined()
  }
})

it('identifies which public username rule failed', () => {
  expect(loginProblem('short', 'username')).toBe('auth.usernameLength')
  expect(loginProblem('12345678', 'username')).toBe('auth.usernameStart')
  expect(loginProblem('hello-world', 'username')).toBe('auth.usernameRules')
})

it('requires a separate username, email address and full name when registering', () => {
  const valid = { name: 'First User', email: 'member@example.com' }
  const password = 'x'.repeat(14)
  expect(registrationProblems(valid.email, password, valid).login).toBeDefined()
  expect(registrationProblems('first.user', password, { ...valid, email: 'new.user' }).email).toBe('auth.emailRules')
  expect(registrationProblems('first.user', password, { ...valid, name: '   ' }).name).toBe('auth.required')
  expect(registrationProblems('first.user', password, valid)).toEqual({
    login: undefined, password: undefined, email: undefined, name: undefined,
  })
})
