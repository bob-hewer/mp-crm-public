import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

// Run against a real Vite production build produced with --manifest.
const directory = resolve(process.argv[2] ?? 'client/dist');
const manifest = JSON.parse(await readFile(resolve(directory, '.vite/manifest.json'), 'utf8'));
const entries = Object.entries(manifest);
const registry = entries.find(([key]) => key.endsWith('/icon-loaders.generated.ts'));
const partition = entries.find(([key]) => key.endsWith('/icon-loaders/a.generated.ts'));
const balloon = entries.find(([key]) => key.endsWith('/icons/IconAirBalloon.mjs'));
if (!registry || !partition || !balloon)
  throw new Error('Icon registry or representative lazy chunk missing');
const bytes = async (entry) => {
  const content = await readFile(resolve(directory, entry.file));
  return { raw: content.length, gzip: gzipSync(content).length };
};
const registryBytes = await bytes(registry[1]);
const balloonBytes = await bytes(balloon[1]);
const partitionBytes = await bytes(partition[1]);
const partitionSizes = await Promise.all(
  entries
    .filter(([key]) => key.includes('/icon-loaders/'))
    .map(async ([, value]) => (await bytes(value)).gzip),
);
const maxPartitionGzip = Math.max(...partitionSizes);
// Registry is a bounded code-free catalogue, not thousands of SVG components.
if (registryBytes.gzip + maxPartitionGzip > 64_000)
  throw new Error('Icon loader catalogue and largest partition exceed 64 kB gzip');
if (balloonBytes.gzip > 4_000) throw new Error('First non-curated icon exceeds 4 kB gzip');
if (entries.some(([key]) => /tabler-icons-vue\.mjs$/.test(key)))
  throw new Error('Package-wide Tabler export chunk regressed');
const staticClosure = (key, seen = new Set()) => {
  if (seen.has(key)) return seen;
  seen.add(key);
  for (const dependency of manifest[key]?.imports ?? []) staticClosure(dependency, seen);
  return seen;
};
const componentChunks = [...staticClosure(balloon[0])].filter((key) => /\/icons\/Icon/.test(key));
if (componentChunks.length !== 1)
  throw new Error('Optional icon statically imports other icon chunks');
console.log(
  JSON.stringify(
    {
      registry: registryBytes,
      firstPartition: partitionBytes,
      maxPartitionGzip,
      firstOptionalIcon: balloonBytes,
      optionalComponentChunks: componentChunks.length,
      budgetsGzip: { catalogueAndLargestPartition: 64_000, firstOptionalIcon: 4_000 },
      scope:
        'Incremental production chunks; shared already-loaded Vue/application imports excluded. Not browser network latency.',
    },
    null,
    2,
  ),
);
