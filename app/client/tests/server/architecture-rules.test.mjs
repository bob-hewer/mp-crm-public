import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boundaryViolation } from '../../scripts/architecture-rules.mjs';

test('platform and optional module boundaries remain explicit', () => {
  assert.ok(boundaryViolation('client/src/core/x.ts', 'client/src/platform/identity/routes.ts'));
  assert.ok(boundaryViolation('client/src/platform/identity/a.ts', 'client/src/platform/operations/application/operations-api.ts'));
  assert.ok(boundaryViolation('client/src/platform/identity/a.ts', 'modules/Music/client/public.ts'));
  assert.ok(boundaryViolation('modules/Music/client/a.ts', 'client/src/platform/identity/routes.ts'));
  assert.ok(boundaryViolation('client/src/bootstrap/a.ts', 'server/src/a.py'));
  assert.equal(boundaryViolation('client/src/bootstrap/a.ts', 'client/src/platform/identity/routes.ts'), null);
  assert.equal(boundaryViolation('client/src/platform/identity/views/a.vue', 'client/src/platform/identity/application/a.ts'), null);
});
