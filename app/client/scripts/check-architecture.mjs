/** Static dependency guard for the isolated Vue workspace, including SFC scripts. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { parse } from '@vue/compiler-sfc';
import { boundaryViolation } from './architecture-rules.mjs';

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const errors = [];
const dependencies = new Map();
const normalize = value => value.split(path.sep).join('/');

function walk(directory) {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? walk(file) : /\.(?:ts|vue)$/u.test(file) ? [file] : [];
  });
}
function isInsideRoot(candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}
function resolve(from, specifier) {
  let target;
  if (specifier.startsWith('@core/')) target = path.join(root, 'client/src/core', specifier.slice(6));
  else if (specifier.startsWith('@platform/')) target = path.join(root, 'client/src/platform', specifier.slice(10));
  else if (specifier.startsWith('@/')) target = path.join(root, 'client/src', specifier.slice(2));
  else if (specifier.startsWith('@modules/')) target = path.join(root, 'modules', specifier.slice(9));
  else if (specifier.startsWith('@resources/')) target = path.join(root, 'resources/client', specifier.slice(11));
  else if (specifier.startsWith('.')) target = path.resolve(path.dirname(from), specifier);
  else return null;
  return [target, `${target}.ts`, `${target}.vue`, `${target}.json`, path.join(target, 'index.ts')].find(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile()) ?? target;
}

const files = [...walk(path.join(root, 'client/src')), ...walk(path.join(root, 'modules'))];
const tabler = JSON.parse(fs.readFileSync(path.join(root, 'node_modules/@iconify-json/tabler/icons.json'), 'utf8'));
for (const file of files) {
  const relative = normalize(path.relative(root, file));
  const raw = fs.readFileSync(file, 'utf8');
  for (const match of raw.matchAll(/["'`]i-([a-z]+)-([a-z0-9-]+)/gu)) {
    const [, collection, name] = match;
    if (collection !== 'tabler') errors.push(`${relative}: non-Tabler icon ${match[0]}`);
    else if (!tabler.icons[name] && !tabler.aliases?.[name]) errors.push(`${relative}: unknown Tabler icon ${name}`);
  }
  if (/@ts-(?:ignore|nocheck)|eslint-disable|\bv-html\b/u.test(raw)) errors.push(`${relative}: type/lint bypass or raw HTML is forbidden`);
  let script = raw;
  if (file.endsWith('.vue')) {
    const parsed = parse(raw, { filename: file });
    if (parsed.errors.length) errors.push(`${relative}: invalid SFC`);
    script = [parsed.descriptor.script?.content, parsed.descriptor.scriptSetup?.content].filter(Boolean).join('\n');
  }
  const source = ts.createSourceFile(`${file}.ts`, script, ts.ScriptTarget.Latest, true);
  const imports = [];
  function visit(node) {
    if (node.kind === ts.SyntaxKind.AnyKeyword) errors.push(`${relative}: explicit any is forbidden`);
    if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && ['eval', 'Function'].includes(node.expression.getText(source))) errors.push(`${relative}: dynamic code execution is forbidden`);
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      imports.push({ value: node.moduleSpecifier.text, typeOnly: ts.isImportDeclaration(node) ? node.importClause?.isTypeOnly : node.isTypeOnly });
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) imports.push({ value: node.arguments[0].text, typeOnly: false });
    ts.forEachChild(node, visit);
  }
  visit(source);
  const links = [];
  for (const imported of imports) {
    if (imported.value === 'react' || imported.value.startsWith('@core/contracts') || imported.value.includes('@nestjs/')) errors.push(`${relative}: legacy runtime dependency ${imported.value}`);
    if (imported.value === 'pinia' && relative !== 'client/src/core/shell/ui-state.ts' && !relative.startsWith('client/src/bootstrap/')) errors.push(`${relative}: Pinia is reserved for ephemeral shell state`);
    const destination = resolve(file, imported.value);
    if (!destination) continue;
    if (!isInsideRoot(destination) || !fs.existsSync(destination)) { errors.push(`${relative}: unresolved/outside import ${imported.value}`); continue; }
    const target = normalize(path.relative(root, destination));
    const violation = boundaryViolation(relative, target);
    if (violation) errors.push(`${relative}: ${violation}: ${target}`);
    if (!imported.typeOnly) links.push(target);
  }
  dependencies.set(relative, links);
}
const visiting = new Set();
const visited = new Set();
function checkCycle(file, stack = []) {
  if (visited.has(file)) return;
  if (visiting.has(file)) { errors.push(`Runtime import cycle: ${[...stack, file].join(' -> ')}`); return; }
  visiting.add(file);
  for (const target of dependencies.get(file) ?? []) checkCycle(target, [...stack, file]);
  visiting.delete(file);
  visited.add(file);
}
for (const file of dependencies.keys()) checkCycle(file);
if (errors.length) { console.error(errors.join('\n')); process.exitCode = 1; }
else console.info(`Architecture checked: ${dependencies.size} files, no forbidden dependencies or runtime cycles`);
