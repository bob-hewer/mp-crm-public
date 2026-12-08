import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

// Run against a real Vite production build produced with --manifest.
const directory = resolve(process.argv[2] ?? 'client/dist');
const manifest = JSON.parse(await readFile(resolve(directory, '.vite/manifest.json'), 'utf8'));
const entries = Object.entries(manifest);
const registry = entries.find(([key]) => key.endsWith('virtual:mp-crm-icons/catalogue'));
const partitions = entries.filter(([key]) => key.includes('virtual:mp-crm-icons/partition/'));
if (!registry || !partitions.length)
  throw new Error('Local Tabler catalogue or partitions missing');

const entryKeys = entries.filter(([, entry]) => entry.isEntry).map(([key]) => key);
function staticClosure(keys) {
  const visited = new Set();
  function visit(key) {
    if (visited.has(key)) return;
    visited.add(key);
    for (const dependency of manifest[key].imports ?? []) visit(dependency);
  }
  for (const key of keys) visit(key);
  return visited;
}
if (!entryKeys.length) throw new Error('Vite entry is missing');
const initialChunks = staticClosure(entryKeys);

const [registryKey, registryEntry] = registry;
if (!registryEntry.isDynamicEntry || initialChunks.has(registryKey))
  throw new Error('Tabler catalogue must be loaded on demand');
const catalogueChunks = staticClosure([registryKey]);

const dynamicImports = new Set(registryEntry.dynamicImports);
if (dynamicImports.size !== partitions.length)
  throw new Error('Tabler catalogue must load exactly the local glyph partitions');
for (const [key, partition] of partitions) {
  if (
    !partition.isDynamicEntry ||
    initialChunks.has(key) ||
    catalogueChunks.has(key) ||
    !dynamicImports.has(key) ||
    partition.imports?.length ||
    partition.dynamicImports?.length
  )
    throw new Error(`Tabler partition must be self-contained and loaded on demand: ${key}`);
}

function filesFor(keys) {
  return new Set([...keys].map((key) => manifest[key].file));
}

async function bytes(file) {
  const content = await readFile(resolve(directory, file));
  return { raw: content.length, gzip: gzipSync(content).length };
}

async function totalBytes(files) {
  const sizes = await Promise.all([...files].map(bytes));
  return sizes.reduce(
    (total, size) => ({ raw: total.raw + size.raw, gzip: total.gzip + size.gzip }),
    { raw: 0, gzip: 0 },
  );
}

const initialFiles = filesFor(initialChunks);
const coldCatalogue = await totalBytes(filesFor(catalogueChunks).difference(initialFiles));
const partitionSizes = await Promise.all(
  partitions.map(async ([key, entry]) => ({ key, ...(await bytes(entry.file)) })),
);
const largestPartition = partitionSizes.reduce((largest, partition) =>
  partition.gzip > largest.gzip ? partition : largest,
);
const catalogueAndLargestPartition = 64_000;
const firstOptionalIcon = 4_000;
const catalogueAndPartitionGzip = coldCatalogue.gzip + largestPartition.gzip;
if (catalogueAndPartitionGzip > catalogueAndLargestPartition)
  throw new Error(
    `Icon catalogue and largest partition exceed 64 kB gzip: ${catalogueAndPartitionGzip} bytes`,
  );
if (largestPartition.gzip > firstOptionalIcon)
  throw new Error(`Optional icon partition exceeds 4 kB gzip: ${largestPartition.key}`);

console.log(
  JSON.stringify(
    {
      initialJavaScript: await totalBytes(initialFiles),
      coldCatalogue,
      catalogueAndPartitionGzip,
      partitions: partitions.length,
      largestPartition,
      budgetsGzip: { catalogueAndLargestPartition, firstOptionalIcon },
    },
    null,
    2,
  ),
);
