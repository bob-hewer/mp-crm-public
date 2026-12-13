import { expect, it } from 'vitest'
import { registrationProblems } from './iam-registration'

// Include Go IAM TestPasswordAndLoginPolicy examples and exercise the length
// boundaries that cannot be represented by native UTF-16 minlength/maxlength.
it('accepts supported usernames, addresses and surrounding login whitespace', () => {
  for (const login of ['First.User', 'a_123456', 'x'.repeat(254), ' Admin@Example.COM ', ' USER@XN--BCHER-KVA.Example.COM ']) {
    expect(registrationProblems(login, '').login, login).toBeUndefined()
  }
})

it('rejects invalid names, malformed email domains and reserved suffixes', () => {
  for (const login of [
    'owner', '12345678', 'x'.repeat(255), 'too-short', 'я@example.com', 'a@@example.com',
    'u@ab--cd.example.com', 'u@xn--a.example.com', 'a..b@example.com', 'a@-example.com',
    ...['arpa', 'invalid', 'local', 'localhost', 'onion', 'TEST'].map(suffix => 'qa@example.' + suffix),
  ]) {
    expect(registrationProblems(login, '').login, login).toBeDefined()
  }
})

it('counts code points in a new password without trimming or accepting unpaired surrogates', () => {
  for (const password of ['Ш'.repeat(13) + ' ', '😀'.repeat(14), '😀'.repeat(1024)]) {
    expect(registrationProblems('', password).password).toBeUndefined()
  }
  for (const password of ['pw', '😀'.repeat(13), 'x'.repeat(1025), 'x'.repeat(13) + '\ud800']) {
    expect(registrationProblems('', password).password).toBeDefined()
  }
})

it('identifies which public username rule failed', () => {
  expect(registrationProblems('short', '').login).toBe('auth.usernameLength')
  expect(registrationProblems('12345678', '').login).toBe('auth.usernameStart')
  expect(registrationProblems('hello-world', '').login).toBe('auth.usernameRules')
})
