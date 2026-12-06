/** Static dependency guard for the isolated Vue workspace, including SFC scripts. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { alg, Graph } from '@dagrejs/graphlib';
import tabler from '@iconify-json/tabler/icons.json' with { type: 'json' };
import { parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import { createServer } from 'vite';
import { boundaryViolation } from './architecture-rules.mjs';

const workspace = fileURLToPath(new URL('../..', import.meta.url));
const normalize = (value) => value.split(path.sep).join('/');

function sourceFiles(root) {
  return ['client/src', 'modules']
    .flatMap((directory) => {
      const source = path.join(root, directory);
      if (!fs.existsSync(source)) return [];
      return fs
        .readdirSync(source, { recursive: true, withFileTypes: true })
        .filter((entry) => !entry.isDirectory() && /\.(?:ts|vue)$/u.test(entry.name))
        .map((entry) => path.join(entry.parentPath, entry.name));
    })
    .sort();
}

function inspectSource(file, relative, errors) {
  const raw = fs.readFileSync(file, 'utf8');
  for (const match of raw.matchAll(/["'`]i-([a-z]+)-([a-z0-9-]+)/gu)) {
    const [, collection, name] = match;
    if (collection !== 'tabler') errors.push(`${relative}: non-Tabler icon ${match[0]}`);
    else if (!tabler.icons[name] && !tabler.aliases?.[name])
      errors.push(`${relative}: unknown Tabler icon ${name}`);
  }
  if (/@ts-(?:ignore|nocheck)|eslint-disable|\bv-html\b/u.test(raw)) {
    errors.push(`${relative}: type/lint bypass or raw HTML is forbidden`);
  }
  let script = raw;
  if (file.endsWith('.vue')) {
    const parsed = parse(raw, { filename: file });
    if (parsed.errors.length) errors.push(`${relative}: invalid SFC`);
    script = [parsed.descriptor.script?.content, parsed.descriptor.scriptSetup?.content]
      .filter(Boolean)
      .join('\n');
  }
  const source = ts.createSourceFile(file, script, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const imports = [];
  function visit(node) {
    if (node.kind === ts.SyntaxKind.AnyKeyword)
      errors.push(`${relative}: explicit any is forbidden`);
    if (
      (ts.isCallExpression(node) || ts.isNewExpression(node)) &&
      ['eval', 'Function'].includes(node.expression.getText(source))
    ) {
      errors.push(`${relative}: dynamic code execution is forbidden`);
    }
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const typeOnly = ts.isImportDeclaration(node)
        ? node.importClause?.isTypeOnly
        : node.isTypeOnly;
      imports.push({ value: node.moduleSpecifier.text, typeOnly });
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const argument = node.arguments[0];
      if (argument && ts.isStringLiteralLike(argument))
        imports.push({ value: argument.text, typeOnly: false });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return imports;
}

function checkDependencyPolicy(relative, value, errors) {
  if (value === 'react' || value.startsWith('@core/contracts') || value.includes('@nestjs/')) {
    errors.push(`${relative}: legacy runtime dependency ${value}`);
  }
  if (
    value === 'pinia' &&
    relative !== 'client/src/core/shell/ui-state.ts' &&
    !relative.startsWith('client/src/bootstrap/')
  ) {
    errors.push(`${relative}: Pinia is reserved for ephemeral shell state`);
  }
}

function typeScriptResolver(root) {
  const config = ts.getParsedCommandLineOfConfigFile(
    path.join(root, 'client/tsconfig.json'),
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic(diagnostic) {
        throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
      },
    },
  );
  const normalizeCase = ts.sys.useCaseSensitiveFileNames
    ? (value) => value
    : (value) => value.toLowerCase();
  const cache = ts.createModuleResolutionCache(root, normalizeCase, config.options);
  return (value, file) =>
    ts.resolveModuleName(value, file, config.options, ts.sys, cache).resolvedModule
      ?.resolvedFileName;
}

/** Return a workspace file, null for a loaded virtual/external module, or undefined for a failed lookup. */
async function resolveImport(root, vite, resolveTypeScript, file, { value, typeOnly }) {
  const typeTarget = typeOnly && resolveTypeScript(value, file);
  const resolved = typeTarget ? { id: typeTarget } : await vite.resolveId(value, file);
  if (!resolved) return undefined;
  if (!path.isAbsolute(resolved.id)) {
    if (resolved.external) return null;
    // Virtual modules are valid only when a configured plugin can load the resolved ID.
    try {
      return (await vite.load(resolved.id)) == null ? undefined : null;
    } catch {
      return undefined;
    }
  }
  const [filePath] = resolved.id.split(/[?#]/u, 1);
  if (!fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) return undefined;
  const target = normalize(path.relative(root, fs.realpathSync(filePath)));
  if (target === '..' || target.startsWith('../') || path.isAbsolute(target)) return undefined;
  return target;
}

export async function checkArchitecture(root = workspace) {
  root = fs.realpathSync(root);
  const files = sourceFiles(root);
  const graph = new Graph();
  for (const file of files) graph.setNode(normalize(path.relative(root, file)));
  const errors = [];
  const resolveTypeScript = typeScriptResolver(root);
  const server = await createServer({
    configFile: path.join(root, 'client/vite.config.ts'),
    configLoader: 'native',
    appType: 'custom',
    server: { middlewareMode: true, ws: false, watch: null },
    plugins: [
      {
        name: 'mp-crm-architecture-check',
        enforce: 'post',
        config(config) {
          // Inline arrays merge with the app config. Clear its optimizer entries after merging.
          config.optimizeDeps = { ...config.optimizeDeps, noDiscovery: true, include: [] };
        },
      },
    ],
  });
  try {
    const vite = server.environments.client.pluginContainer;
    for (const file of files) {
      const relative = normalize(path.relative(root, file));
      for (const imported of inspectSource(file, relative, errors)) {
        checkDependencyPolicy(relative, imported.value, errors);
        const target = await resolveImport(root, vite, resolveTypeScript, file, imported);
        if (target === undefined) {
          errors.push(`${relative}: unresolved/outside import ${imported.value}`);
          continue;
        }
        if (target === null) continue;
        const violation = boundaryViolation(relative, target);
        if (violation) errors.push(`${relative}: ${violation}: ${target}`);
        if (!imported.typeOnly && graph.hasNode(target)) graph.setEdge(relative, target);
      }
    }
  } finally {
    await server.close();
  }
  for (const cycle of alg.findCycles(graph)) {
    errors.push(`Runtime import cycle: ${cycle.sort().join(', ')}`);
  }
  return { errors, fileCount: files.length };
}

if (import.meta.main) {
  const { errors, fileCount } = await checkArchitecture();
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  } else {
    console.info(
      `Architecture checked: ${fileCount} files, no forbidden dependencies or runtime cycles`,
    );
  }
}
