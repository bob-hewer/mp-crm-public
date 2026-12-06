/** Static dependency guard for the isolated Vue workspace, including SFC scripts. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { alg, Graph } from '@dagrejs/graphlib';
import tabler from '@iconify-json/tabler/icons.json' with { type: 'json' };
import { parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import { createIdResolver, createServer } from 'vite';
import { boundaryViolation } from './architecture-rules.mjs';

const workspace = fileURLToPath(new URL('../..', import.meta.url));
const normalize = (value) => value.split(path.sep).join('/');

function workspacePath(root, file) {
  const relative = normalize(path.relative(root, file));
  if (relative === '..' || relative.startsWith('../') || path.isAbsolute(relative))
    return undefined;
  return relative;
}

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

function checkDependencyPolicy(relative, source, value, errors) {
  if (value === 'react' || value.startsWith('@core/contracts') || value.includes('@nestjs/')) {
    errors.push(`${relative}: legacy runtime dependency ${value}`);
  }
  if (
    value === 'pinia' &&
    ![relative, source].every(
      (entry) =>
        entry === 'client/src/core/shell/ui-state.ts' || entry.startsWith('client/src/bootstrap/'),
    )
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

function fileFromId(id) {
  return id && path.isAbsolute(id) ? id.split(/[?#]/u, 1)[0] : undefined;
}

/** Return the workspace paths, null for a loaded virtual/external module, or undefined for a failed lookup. */
async function resolveImport(
  root,
  client,
  resolveEntry,
  resolveTypeScript,
  file,
  { value, typeOnly },
) {
  const vite = client.pluginContainer;
  const typeTarget = typeOnly && resolveTypeScript(value, file);
  const resolved = typeTarget ? { id: typeTarget } : await vite.resolveId(value, file);
  if (!resolved) return undefined;
  const filePath = fileFromId(resolved.id);
  if (!filePath) {
    if (resolved.external) return null;
    // Virtual modules are valid only when a configured plugin can load the resolved ID.
    try {
      return (await vite.load(resolved.id)) == null ? undefined : null;
    } catch {
      return undefined;
    }
  }
  if (!fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) return undefined;
  const realFile = fs.realpathSync(filePath);
  const target = workspacePath(root, realFile);
  let entry = workspacePath(root, filePath);
  if (target === undefined || entry === undefined) return undefined;
  if (!typeTarget && entry === target) {
    // Retain a symlink's placement for boundary rules without changing Vite's actual target.
    const entryFile = fileFromId(await resolveEntry(client, value, file));
    if (
      entryFile &&
      entryFile !== filePath &&
      fs.statSync(entryFile, { throwIfNoEntry: false })?.isFile() &&
      fs.realpathSync(entryFile) === realFile
    ) {
      entry = workspacePath(root, entryFile);
      if (entry === undefined) return undefined;
    }
  }
  return { target, entry };
}

function checkBoundaries(relative, source, { target, entry }, errors) {
  for (const destination of new Set([entry, target])) {
    const violation =
      boundaryViolation(relative, destination) ??
      (relative === source ? null : boundaryViolation(source, destination));
    if (violation) {
      errors.push(`${relative}: ${violation}: ${destination}`);
      return;
    }
  }
}

export async function checkArchitecture(root = workspace) {
  root = fs.realpathSync(root);
  const errors = [];
  const graph = new Graph();
  const paths = sourceFiles(root);
  const files = paths.flatMap((file) => {
    const relative = normalize(path.relative(root, file));
    const realFile = fs.realpathSync(file);
    const source = workspacePath(root, realFile);
    if (source === undefined) {
      errors.push(`${relative}: source file resolves outside the app workspace`);
      return [];
    }
    if (!graph.hasNode(source) || source === relative) graph.setNode(source, relative);
    return [{ file, realFile, relative, source }];
  });
  const resolveTypeScript = typeScriptResolver(root);
  const server = await createServer({
    configFile: path.join(root, 'client/vite.config.ts'),
    configLoader: 'native',
    appType: 'custom',
    server: { middlewareMode: true, ws: false },
    plugins: [
      {
        name: 'mp-crm-architecture-check',
        enforce: 'post',
        config(config) {
          // Vite ignores null overrides and merges arrays when combining inline and app configs.
          config.server.watch = null;
          config.optimizeDeps = { ...config.optimizeDeps, noDiscovery: true, include: [] };
        },
      },
    ],
  });
  try {
    const client = server.environments.client;
    const resolveEntry = createIdResolver(server.config, { preserveSymlinks: true });
    for (const { file, realFile, relative, source } of files) {
      const importer = client.config.resolve.preserveSymlinks ? file : realFile;
      for (const imported of inspectSource(importer, relative, errors)) {
        checkDependencyPolicy(relative, source, imported.value, errors);
        const resolved = await resolveImport(
          root,
          client,
          resolveEntry,
          resolveTypeScript,
          importer,
          imported,
        );
        if (resolved === undefined) {
          errors.push(`${relative}: unresolved/outside import ${imported.value}`);
          continue;
        }
        if (resolved === null) continue;
        checkBoundaries(relative, source, resolved, errors);
        if (!imported.typeOnly && graph.hasNode(resolved.target))
          graph.setEdge(source, resolved.target);
      }
    }
  } finally {
    await server.close();
  }
  for (const cycle of alg.findCycles(graph)) {
    errors.push(
      `Runtime import cycle: ${cycle
        .map((source) => graph.node(source))
        .sort()
        .join(', ')}`,
    );
  }
  return { errors, fileCount: paths.length };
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
