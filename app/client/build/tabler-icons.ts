import { icons as tabler } from '@iconify-json/tabler';
import { addCollection, getIcon } from '@iconify/vue';
import ts from 'typescript';
import type { Plugin } from 'vite';
import { curatedIcons } from '../src/core/ui/curated-icons.ts';
import supportedNames from './tabler-icon-names.json' with { type: 'json' };

const namespace = 'virtual:mp-crm-icons/';
const eagerNames = [...new Set(Object.values(curatedIcons).map(({ icon }) => icon))];
const markdownNames = [
  'letter-t',
  'h-1',
  'h-2',
  'h-3',
  'h-4',
  'h-5',
  'h-6',
  'list',
  'list-numbers',
  'list-check',
  'blockquote',
  'code',
  'separator',
  'bold',
  'italic',
  'highlight',
  'strikethrough',
  'square',
];

// The previous Tabler Vue exports used these replacements for retired names.
const legacyGlyphs = new Map([
  ['align-justified', 'align-left-justified'],
  ['box-seam', 'package'],
  ['discount-check-filled', 'rosette-discount-check-filled'],
  ['message-circle-2', 'message-circle'],
  ['message-circle-2-filled', 'message-circle-filled'],
]);

function iconModule(names: readonly string[]) {
  const entries = names.map((name) => {
    const glyphName = legacyGlyphs.get(name) ?? name;
    const icon = getIcon(`tabler:${glyphName}`);
    if (!icon) throw new Error(`The local Tabler collection is missing "${glyphName}"`);
    return [
      name,
      {
        ...icon,
        // Put the shared outline width on the SVG so AppIcon can override it.
        body: icon.body.replaceAll(' stroke-width="2"', ''),
      },
    ];
  });
  return `export const icons = ${JSON.stringify(Object.fromEntries(entries))};`;
}

function catalogueModule(sources: ReadonlyMap<string, readonly string[]>) {
  const { factory } = ts;
  const importKeyword = factory.createToken(ts.SyntaxKind.ImportKeyword);
  if (!ts.isExpression(importKeyword))
    throw new Error('Unable to create a Tabler import expression');
  // Vite needs a string literal in each import so the partitions remain lazy.
  const partitions = Array.from(sources, ([key, names]) =>
    factory.createObjectLiteralExpression([
      factory.createPropertyAssignment(
        'names',
        factory.createArrayLiteralExpression(
          names.map((name) => factory.createStringLiteral(name)),
        ),
      ),
      factory.createPropertyAssignment(
        'load',
        factory.createArrowFunction(
          undefined,
          undefined,
          [],
          undefined,
          undefined,
          factory.createCallExpression(importKeyword, undefined, [
            factory.createStringLiteral(namespace + key),
          ]),
        ),
      ),
    ]),
  );
  const declaration = factory.createVariableStatement(
    [factory.createModifier(ts.SyntaxKind.ExportKeyword)],
    factory.createVariableDeclarationList(
      [
        factory.createVariableDeclaration(
          'partitions',
          undefined,
          undefined,
          factory.createArrayLiteralExpression(partitions, true),
        ),
      ],
      ts.NodeFlags.Const,
    ),
  );
  const file = factory.createSourceFile(
    [declaration],
    factory.createToken(ts.SyntaxKind.EndOfFileToken),
    ts.NodeFlags.None,
  );
  return ts.createPrinter().printFile(file);
}

export function tablerIcons(): Plugin {
  const eager = new Set<string>(eagerNames);
  const optional = supportedNames.filter((name) => !eager.has(name));
  const sources = new Map<string, readonly string[]>();
  // Group adjacent glyphs so opening the picker does not request an asset per
  // icon. The production gate checks the compressed size of every partition.
  const iconsPerPartition = 16;
  for (let index = 0; index < optional.length; index += iconsPerPartition) {
    const names = optional.slice(index, index + iconsPerPartition);
    sources.set(`partition/${names[0]}`, names);
  }

  const catalogue = catalogueModule(sources);
  sources.set('eager', eagerNames);
  sources.set('markdown', markdownNames);

  return {
    name: 'mp-crm-local-tabler',
    buildStart() {
      if (!addCollection(tabler)) throw new Error('Unable to read the local Tabler collection');
    },
    resolveId(id) {
      if (id.startsWith(namespace)) return `\0${id}`;
    },
    load(id) {
      if (!id.startsWith(`\0${namespace}`)) return;
      const key = id.slice(namespace.length + 1);
      if (key === 'catalogue') return catalogue;
      const names = sources.get(key);
      if (!names) this.error(`Unknown local Tabler module "${key}"`);
      return iconModule(names);
    },
  };
}
