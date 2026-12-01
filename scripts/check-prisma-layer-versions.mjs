#!/usr/bin/env node
// The Lambda functions load the Prisma runtime and pg from the Prisma layer at
// runtime but from the root tree in their tests. Fails when the layer lockfile and
// the root lockfile resolve any layer dependency or override to different versions.
// Usage: node scripts/check-prisma-layer-versions.mjs [repoRoot]
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(process.argv[2] ?? join(import.meta.dirname, '..'));
const layerDir = join(root, 'layers/prisma-runtime/nodejs');

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const resolved = (lock, name) => lock.packages?.[`node_modules/${name}`]?.version;

const layerPkg = readJson(join(layerDir, 'package.json'));
const layerDeps = [...Object.keys(layerPkg.dependencies ?? {}), ...Object.keys(layerPkg.overrides ?? {})];
const layerLock = readJson(join(layerDir, 'package-lock.json'));
const rootLock = readJson(join(root, 'package-lock.json'));

const problems = layerDeps.flatMap((name) => {
  const layer = resolved(layerLock, name);
  const tree = resolved(rootLock, name);
  if (!layer) return [`${name}: missing from layers/prisma-runtime/nodejs/package-lock.json`];
  if (!tree) return [`${name}: missing from the root package-lock.json`];
  if (layer !== tree) return [`${name}: layer resolves ${layer}, root tree resolves ${tree}`];
  return [];
});

if (problems.length) {
  console.error('Prisma layer and root tree disagree on runtime versions:');
  for (const p of problems) console.error(`  ${p}`);
  console.error('Pin the layer dependency to the root version and regenerate its lockfile (layers/prisma-runtime/README.md).');
  process.exit(1);
}
console.log(`Prisma layer matches the root tree: ${layerDeps.map((n) => `${n}@${resolved(layerLock, n)}`).join(', ')}`);
