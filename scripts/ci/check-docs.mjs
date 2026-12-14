import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const files = execFileSync(
  'git',
  ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
  {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  },
)
  .split('\0')
  .filter((file) => file.endsWith('.md') && existsSync(join(root, file)))
  .map((file) => join(root, file));
const invalid = [];
for (const path of files) {
  const source = readFileSync(path, 'utf8');
  // Fenced examples may intentionally contain illustrative links.
  const prose = source.replace(/^```[^\n]*\n[\s\S]*?^```[^\n]*$/gm, '');
  for (const match of prose.matchAll(/\]\(<?([^\s)>]+)>?(?:\s+"[^"]*")?\)/g)) {
    const target = match[1];
    if (/^(?:[\w+.-]+:|#)/.test(target)) continue;
    const file = decodeURIComponent(target.split('#')[0]);
    const absolute = file.startsWith('/')
      ? join(root, file)
      : resolve(dirname(path), file);
    if (!existsSync(absolute))
      invalid.push(`${relative(root, path)} -> ${target}`);
  }
}
if (invalid.length)
  throw new Error(
    `Missing relative documentation targets:\n${invalid.join('\n')}`,
  );
console.info(`Checked links in ${files.length} Markdown files.`);
