import { readFileSync } from 'node:fs';

const testDirectory = 'mp-frontend/e2e/';

// Playwright interprets positional file arguments as regular expressions.
export function browserFileFilters(files) {
  if (!Array.isArray(files) || !files.length)
    throw new Error('No browser specs in the mandatory selection');
  return files.map((path) => {
    if (
      typeof path !== 'string' ||
      !path.startsWith(testDirectory) ||
      path.split('/').some((part) => !part || part === '.' || part === '..')
    )
      throw new Error(`Invalid browser spec path: ${path}`);
    return '/' + path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$';
  });
}

export function verifyBrowserDiscovery({ suites, errors }, files) {
  if (errors?.length) throw new Error('Playwright reported suite errors');
  const remaining = new Set(files);
  if (!files.length || remaining.size !== files.length)
    throw new Error('Invalid browser selection');
  for (const suite of suites) {
    const path = testDirectory + suite.file;
    if (!remaining.delete(path))
      throw new Error(`Unplanned browser spec: ${path}`);
  }
  if (remaining.size)
    throw new Error(`Missing browser specs: ${[...remaining].join(', ')}`);
}

export function verifyBrowserReport(reportFile, files) {
  const report = JSON.parse(readFileSync(reportFile, 'utf8'));
  const { suites, stats } = report;
  if (!stats.expected || stats.skipped || stats.unexpected || stats.flaky)
    throw new Error(`Incomplete browser run: ${JSON.stringify(stats)}`);
  verifyBrowserDiscovery(report, files);
  for (const suite of suites) {
    if (!allTestsPassed(suite))
      throw new Error(`Incomplete browser spec: ${testDirectory + suite.file}`);
  }
}

function allTestsPassed(suite) {
  const tests = (suite.specs ?? []).flatMap((spec) => spec.tests);
  const groups = suite.suites ?? [];
  return (
    !!(tests.length || groups.length) &&
    tests.every(
      (test) =>
        test.expectedStatus === 'passed' &&
        test.results.length &&
        test.results.every((result) => result.status === 'passed'),
    ) &&
    groups.every(allTestsPassed)
  );
}
