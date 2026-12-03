import { describe, expect, it } from 'vitest';
import { displayVersion } from '../../build/app-version';

describe('application version label', () => {
  it('uses the prepared version for both local and development builds', () => {
    expect(displayVersion('1.2.1', { development: true })).toBe('v1.2.1-dev');
    expect(displayVersion('0.1.0-alpha.1', { development: true })).toBe('v0.1.0-alpha.1-dev');
  });

  it('omits the development suffix only for a release build', () => {
    expect(displayVersion('1.2.1', { development: false })).toBe('v1.2.1');
    expect(displayVersion('0.1.0-rc.3', { development: false })).toBe('v0.1.0-rc.3');
  });

  it('rejects invalid labels before embedding them in the client', () => {
    expect(() => displayVersion('1.2.1-foo', { development: true })).toThrow();
  });
});
