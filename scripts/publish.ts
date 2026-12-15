import { access, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { selectPublicPackages } from './public-packages';

const root = fileURLToPath(new URL('../', import.meta.url));
const { version } = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
const packages = selectPublicPackages(process.argv.slice(2));
const tarballs = packages.map(pkg => resolve(root, `artifacts/knosh-anana-${pkg.id}-${version}.tgz`));
await Promise.all(tarballs.map(path => access(path)));

for (const tarball of tarballs) {
  const result = Bun.spawnSync(
    ['npm', 'publish', tarball, '--access', 'public', '--ignore-scripts'],
    { cwd: root, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' },
  );
  if (result.exitCode !== 0) {
    throw new Error(`npm publish failed for ${tarball} (${result.exitCode})`);
  }
}
