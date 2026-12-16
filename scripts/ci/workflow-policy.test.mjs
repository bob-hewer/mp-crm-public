import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { verifyBranch } from './branch-policy.mjs';

const read = (file) =>
  readFileSync(
    new URL(`../../.github/workflows/${file}.yml`, import.meta.url),
    'utf8',
  );

test('main accepts individual and combined working branches without develop history', () => {
  for (const source of ['fix/records', 'refactor/crm-standardization'])
    verifyBranch({ target: 'main', source, mergedDevelopHistory: false });
  for (const [source, mergedDevelopHistory] of [
    ['develop', false],
    ['integration/experiment', false],
    ['refactor/crm-standardization', true],
  ])
    assert.throws(
      () => verifyBranch({ target: 'main', source, mergedDevelopHistory }),
      /main/i,
    );
  for (const source of ['main', 'fix/records', 'integration/experiment'])
    verifyBranch({ target: 'develop', source, mergedDevelopHistory: true });
});

test('automatic checks run only for pull requests to main or develop', () => {
  const directory = new URL('../../.github/workflows/', import.meta.url);
  for (const name of readdirSync(directory).filter((file) =>
    /\.ya?ml$/.test(file),
  )) {
    const source = readFileSync(new URL(name, directory), 'utf8');
    assert.doesNotMatch(source, /^  (push|pull_request_target):/m, name);
    if (source.includes('pull_request:'))
      assert.match(
        source,
        /pull_request:\s*\n\s*branches: \[main, develop\]/,
        name,
      );
  }
});

test('PR CI checks the proposed merge and cannot publish or deploy', () => {
  const workflow = read('pull-request');
  assert.match(workflow, /types: \[opened, synchronize, reopened\]/);
  assert.match(workflow, /pull_request:\s*\n\s*branches: \[main, develop\]/);
  assert.match(
    workflow,
    /BASE_SHA: \$\{\{ github\.event\.pull_request\.base\.sha \}\}/,
  );
  assert.match(
    workflow,
    /REF_HEAD: \$\{\{ github\.event\.pull_request\.head\.sha \}\}/,
  );
  assert.doesNotMatch(
    workflow,
    /pull_request_target|packages: write|contents: write|\bref:|publish-release|git push/,
  );
  assert.match(workflow, /node scripts\/ci\/branch-policy\.mjs/);
  assert.match(workflow, /name: Required pull request checks/);
  assert.match(read('check-suites'), /node scripts\/ci\/check\.mjs preflight/);
  assert.match(workflow, /needs: \[branch, suites\]/);
  assert.match(read('check-suites'), /fail-fast: false/);
  assert.match(read('check-suites'), /max-parallel: 16/);
  assert.equal(
    (read('check-suites').match(/startsWith\(matrix\.part, 'browser'\)/g) ?? [])
      .length,
    2,
  );
  assert.match(read('check-suites'), /preflight-part/);
});

test('release validation produces evidence only after exact candidate lifecycle and recovery', () => {
  const workflow = read('ci');
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/);
  assert.match(
    workflow,
    /node scripts\/ci\/check\.mjs release-runtime "\$CANDIDATE" "\$GITHUB_SHA"/,
  );
  assert.match(
    workflow,
    /CANDIDATE: \$\{\{ needs\.candidate\.outputs\.reference \}\}/,
  );
  assert.match(
    workflow,
    /RELEASE_OPERATIONS: \$\{\{ needs\.verify\.outputs\.operations \}\}/,
  );
  assert.match(
    workflow,
    /RELEASE_LIVE_SPECS: \$\{\{ needs\.verify\.outputs\.live_specs \}\}/,
  );
  const source = read('check-suites');
  assert.match(
    source,
    /live_specs:\s*value: \$\{\{ jobs\.preflight\.outputs\.live_specs \}\}/,
  );
  assert.match(
    source,
    /live_specs: \$\{\{ steps\.run\.outputs\.live_specs \}\}/,
  );
  assert.match(
    workflow,
    /PREVIOUS_RELEASE: \$\{\{ needs\.verify\.outputs\.previous \}\}/,
  );
  assert.match(
    workflow,
    /MP_CRM_TRANSITION_REPORT_ROOT: \.runtime\/release-transitions/,
  );
  assert.match(
    workflow,
    /name: release-transitions-\$\{\{ github\.sha \}\}-\$\{\{ github\.run_attempt \}\}/,
  );
  assert.match(workflow, /needs: \[candidate, runtime\]/);
  assert.doesNotMatch(
    workflow,
    /git push|node scripts\/ci\/publish-release\.mjs|--skip-ci/,
  );
});

test('publication is manual, main-only and leaves branch history alone', () => {
  const workflow = read('publish-release');
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /node scripts\/ci\/publish-release\.mjs/);
  assert.doesNotMatch(
    workflow,
    /\bdevelop\b|git push|git commit|--skip-ci|docker build/,
  );
});
