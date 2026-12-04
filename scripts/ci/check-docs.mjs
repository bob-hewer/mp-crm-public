import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const rootFiles = [
  'README.md',
  'AGENTS.md',
  'CONTRIBUTING.md',
  'CHANGELOG.md',
  'SECURITY.md',
].filter((file) => existsSync(join(root, file)));
const docs = join(root, 'docs');
const files = [
  ...rootFiles.map((file) => join(root, file)),
  ...readdirSync(docs, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => join(entry.parentPath, entry.name)),
];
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
