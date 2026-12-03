// Run with `node client/scripts/check-interface-localization.mjs` from app.
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { baseParse, NodeTypes } from '@vue/compiler-dom';
import { parse } from '@vue/compiler-sfc';

async function files(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const children = await Promise.all(
    entries.map((entry) => {
      const file = join(dir, entry.name);
      return entry.isDirectory() ? files(file) : [file];
    }),
  );
  return children.flat();
}
const attributes = new Set([
  'label',
  'title',
  'aria-label',
  'placeholder',
  'description',
  'message',
  'confirm-label',
  'cancel-label',
  'empty-text',
  'alt',
  'tooltip',
  'help',
  'aria-description',
  'aria-roledescription',
  'aria-valuetext',
  'subtitle',
  'hint',
  'caption',
  'loading-text',
  'summary',
  'heading',
  'search-placeholder',
  'aria-placeholder',
  'success-message',
  'error-message',
  'error',
  'submit-label',
  'back-label',
  'close-label',
  'action-label',
]);
const scriptProperties = new Set([
  ...attributes,
  ...[...attributes].map((name) => name.replace(/-([a-z])/g, (_, c) => c.toUpperCase())),
  'textContent',
  'innerText',
  'labelText',
]);
const domProperties = new Set(['textContent', 'innerText', 'title', 'placeholder', 'ariaLabel']);
const significant = /[\p{L}\p{M}]/u;
const invariant = new Set(['MP CRM API', 'HTTP', 'URL', 'S3', 'ID', 'UUID', 'fx', 'px', '· v']);

function visibleText(value) {
  const text = value.trim();
  return (
    significant.test(text) &&
    !invariant.has(text) &&
    !/^i-tabler-[a-z0-9-]+$/.test(text) &&
    !/^(?:https?:\/\/…?|(?:dd\.mm\.yyyy)(?:, HH:mm)?)$/u.test(text)
  );
}

function inspectExpression(node, report, bindings = new Map(), resolving = new Set()) {
  const inspect = (child) => inspectExpression(child, report, bindings, resolving);
  if (ts.isStringLiteralLike(node)) {
    if (visibleText(node.text)) report(node.text);
  } else if (ts.isIdentifier(node) && bindings.has(node.text) && !resolving.has(node.text)) {
    resolving.add(node.text);
    inspect(bindings.get(node.text));
    resolving.delete(node.text);
  } else if (ts.isTemplateExpression(node)) {
    if (visibleText(node.head.text)) report(node.head.text);
    for (const { literal, expression } of node.templateSpans) {
      inspect(expression);
      if (visibleText(literal.text)) report(literal.text);
    }
  } else if (ts.isConditionalExpression(node)) {
    inspect(node.whenTrue);
    inspect(node.whenFalse);
  } else if (ts.isParenthesizedExpression(node)) {
    inspect(node.expression);
  } else if (ts.isArrayLiteralExpression(node)) {
    for (const child of node.elements) inspect(child);
  } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
    const first = node.arguments[0];
    if (first && ['ref', 'shallowRef'].includes(node.expression.text)) inspect(first);
    if (
      first &&
      node.expression.text === 'computed' &&
      (ts.isArrowFunction(first) || ts.isFunctionExpression(first))
    ) {
      if (ts.isBlock(first.body)) {
        for (const statement of first.body.statements)
          if (ts.isReturnStatement(statement) && statement.expression)
            inspect(statement.expression);
      } else inspect(first.body);
    }
  } else if (ts.isBinaryExpression(node)) {
    const operator = node.operatorToken.kind;
    if (
      operator === ts.SyntaxKind.PlusToken ||
      operator === ts.SyntaxKind.QuestionQuestionToken ||
      operator === ts.SyntaxKind.BarBarToken
    )
      inspect(node.left);
    if (
      operator === ts.SyntaxKind.PlusToken ||
      operator === ts.SyntaxKind.QuestionQuestionToken ||
      operator === ts.SyntaxKind.BarBarToken ||
      operator === ts.SyntaxKind.AmpersandAmpersandToken
    )
      inspect(node.right);
  }
}

function attributeExpression(content, report, bindings) {
  if (!content) return;
  const source = ts.createSourceFile('template.ts', `(${content})`, ts.ScriptTarget.Latest, true);
  const expression = source.statements[0];
  if (expression && ts.isExpressionStatement(expression))
    inspectExpression(expression.expression, report, bindings);
}

function checkTemplate(node, report, offset, bindings) {
  const line = node.loc.start.line + offset;
  const hidden = (node.props ?? []).some(
    (attr) =>
      attr.type === NodeTypes.ATTRIBUTE &&
      attr.name === 'aria-hidden' &&
      attr.value?.content === 'true',
  );
  const codeExample = node.tag === 'code' && node.loc.source.startsWith('<code v-pre>');
  if (node.type === NodeTypes.TEXT && visibleText(node.content))
    report(line, 'template text', node.content);
  if (node.type === NodeTypes.INTERPOLATION && node.content.type === NodeTypes.SIMPLE_EXPRESSION)
    attributeExpression(
      node.content.content,
      (text) => report(line, 'interpolation', text),
      bindings,
    );
  for (const attr of node.props ?? []) {
    const attrLine = attr.loc.start.line + offset;
    if (attr.type === NodeTypes.ATTRIBUTE && attributes.has(attr.name)) {
      if (visibleText(attr.value?.content ?? '')) report(attrLine, attr.name, attr.value.content);
    } else if (
      attr.type === NodeTypes.DIRECTIVE &&
      attr.exp?.type === NodeTypes.SIMPLE_EXPRESSION
    ) {
      const role =
        attr.name === 'text' || attr.name === 'tooltip'
          ? attr.name
          : attr.name === 'bind' && attr.arg?.isStatic && attributes.has(attr.arg.content)
            ? attr.arg.content
            : undefined;
      if (role)
        attributeExpression(attr.exp.content, (text) => report(attrLine, role, text), bindings);
    }
  }
  if (!codeExample)
    for (const child of node.children ?? []) {
      // Hidden decorative characters supplement an independently labelled control.
      if (hidden && child.type === NodeTypes.TEXT && /^\s*\p{L}\s*$/u.test(child.content)) continue;
      checkTemplate(child, report, offset, bindings);
    }
}

function diagnosticProperty(file, node, ast) {
  const object = node.parent;
  const call = object?.parent;
  if (
    node.name.getText(ast) === 'message' &&
    ts.isCallExpression(call) &&
    ts.isPropertyAccessExpression(call.expression) &&
    call.expression.name.text === 'addIssue'
  )
    return true; // Zod contract diagnostics enter the error presentation boundary.
  if (
    file.replaceAll('\\', '/').endsWith('/core/ui/NotificationHost.vue.ts') &&
    ts.isPropertyAssignment(object?.parent) &&
    object.parent.name.getText(ast) === 'ui'
  )
    return true; // Nuxt UI class map.
  return false;
}

function checkScript(file, source, report, { offset = 0, allowActiveLocale = false } = {}) {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const bindings = new Map();
  for (const statement of ast.statements) {
    if (
      !ts.isVariableStatement(statement) ||
      !(statement.declarationList.flags & ts.NodeFlags.Const)
    )
      continue;
    for (const declaration of statement.declarationList.declarations)
      if (ts.isIdentifier(declaration.name) && declaration.initializer)
        bindings.set(declaration.name.text, declaration.initializer);
  }
  function visit(node, nested = false) {
    const line = ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1 + offset;
    const check = (expression, role) => {
      if (expression) inspectExpression(expression, (text) => report(line, role, text), bindings);
    };
    const checkNotification = (args = []) => {
      check(args[0], 'notification title');
      const options = args[1];
      if (options && ts.isObjectLiteralExpression(options))
        for (const property of options.properties)
          if (ts.isPropertyAssignment(property) && property.name.getText(ast) === 'body')
            check(property.initializer, 'notification body');
    };
    if (
      ts.isPropertyAssignment(node) &&
      (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)) &&
      scriptProperties.has(node.name.text) &&
      !diagnosticProperty(file, node, ast)
    ) {
      check(node.initializer, node.name.text);
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) &&
      domProperties.has(node.left.name.text)
    ) {
      check(node.right, node.left.name.text);
    } else if (ts.isCallExpression(node)) {
      const method = ts.isPropertyAccessExpression(node.expression)
        ? node.expression.name.text
        : node.expression.getText(ast);
      if (!nested && !allowActiveLocale && method === 'translateUi')
        report(line, 'module initialization would freeze the active locale', '');
      if (
        method === 'setAttribute' &&
        node.arguments[0] &&
        ts.isStringLiteralLike(node.arguments[0]) &&
        attributes.has(node.arguments[0].text)
      )
        check(node.arguments[1], node.arguments[0].text);
      if (method === 'showNotification') checkNotification(node.arguments);
      if (method === 'alert' || method === 'confirm') check(node.arguments[0], method);
      if (method === 'prompt') {
        check(node.arguments[0], 'prompt label');
        check(node.arguments[1], 'prompt default');
      }
      if (
        method === 'error' &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression)
      ) {
        const receiver = bindings.get(node.expression.expression.text);
        if (
          receiver &&
          ts.isCallExpression(receiver) &&
          receiver.expression.getText(ast) === 'useNotifications'
        )
          check(node.arguments[0], 'notification description');
      }
      if (method === 'newStage') check(node.arguments[1], 'stage label');
      if (method === 'h' && node.arguments.length === 3)
        check(node.arguments[2], 'render children');
    } else if (ts.isNewExpression(node) && node.expression.getText(ast) === 'Notification') {
      checkNotification(node.arguments);
    }
    ts.forEachChild(node, (child) => visit(child, nested || ts.isFunctionLike(node)));
  }
  visit(ast);
  return bindings;
}

export function interfaceFindings(file, source) {
  const findings = [];
  const report = (line, role, text) => {
    if (
      file.replaceAll('\\', '/').endsWith('/public/notification-sw.js') &&
      role === 'title' &&
      text.trim() === 'MP CRM'
    )
      return; // Product identification when the worker cannot obtain translations.
    findings.push(`${file}:${line}: ${role}${text ? `: ${text.trim()}` : ''}`);
  };
  if (file.endsWith('.vue')) {
    const { descriptor } = parse(source, { filename: file });
    let bindings;
    for (const [script, setup] of [
      [descriptor.script, false],
      [descriptor.scriptSetup, true],
    ]) {
      if (script) {
        const found = checkScript(file + '.' + (script.lang ?? 'js'), script.content, report, {
          offset: script.loc.start.line - 1,
          allowActiveLocale: setup,
        });
        if (setup) bindings = found;
      }
    }
    if (descriptor.template)
      checkTemplate(
        baseParse(descriptor.template.content),
        report,
        descriptor.template.loc.start.line - 1,
        bindings,
      );
  } else checkScript(file, source, report);
  return findings;
}

async function main() {
  const findings = [];
  const keys = {};
  for (const locale of ['en', 'ru']) {
    keys[locale] = new Set();
    for (const file of await files(`resources/client/i18n/${locale}`)) {
      if (!file.endsWith('.json') || /[\\/]objects[\\/]/.test(file)) continue;
      const entries = JSON.parse(await readFile(file, 'utf8'));
      for (const key of Object.keys(entries)) {
        if (keys[locale].has(key)) findings.push(`${file}: duplicate ${key}`);
        keys[locale].add(key);
      }
    }
  }
  const paths = (await Promise.all(['client/src', 'client/public', 'client/server'].map(files)))
    .flat()
    .filter((file) => /\.(vue|[cm]?[jt]sx?)$/.test(file));
  for (const file of paths) {
    const source = await readFile(file, 'utf8');
    for (const [, key] of source.matchAll(
      /\b(?:translateUi|uiText|new\s+LocalizedError)\(\s*['"]([^'"]+)['"]\s*[,)]/g,
    )) {
      for (const locale of ['en', 'ru'])
        if (!keys[locale].has(key)) findings.push(`${file}: ${locale} missing ${key}`);
    }
    findings.push(...interfaceFindings(file, source));
  }
  if (findings.length) {
    console.error(findings.join('\n'));
    process.exitCode = 1;
  } else {
    console.log(`Localization checked: ${paths.length} source files, dictionaries en and ru`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
