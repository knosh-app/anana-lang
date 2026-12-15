import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { publicPackages } from './public-packages';

const root = fileURLToPath(new URL('../', import.meta.url));
const rootManifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
const version = rootManifest.version;
if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  throw new Error(`Invalid release version: ${version}`);
}

for (const { id: name } of publicPackages) {
  const path = `packages/${name}/package.json`;
  const manifest = JSON.parse(await readFile(resolve(root, path), 'utf8'));
  if (manifest.name !== `@knosh/anana-${name}` || manifest.version !== version) {
    throw new Error(`${path} must be @knosh/anana-${name}@${version}`);
  }
}

const tag = process.argv[2];
if (tag !== undefined && tag !== `v${version}`) {
  throw new Error(`Release tag ${tag} does not match v${version}`);
}
console.log(`Release version: ${version}`);
