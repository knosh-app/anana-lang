import { access, mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { selectPublicPackages } from './public-packages';

const root = fileURLToPath(new URL('../', import.meta.url));
const artifacts = resolve(root, 'artifacts');
const packages = selectPublicPackages(process.argv.slice(2));
await mkdir(artifacts, { recursive: true });

function run(command: string[], cwd: string) {
  const result = Bun.spawnSync(command, { cwd, stdout: 'inherit', stderr: 'inherit' });
  if (result.exitCode !== 0) throw new Error(`${command.join(' ')} failed (${result.exitCode})`);
}

if (packages.some(pkg => pkg.id === 'vscode')) {
  run(['bun', 'packages/vscode/scripts/package.ts'], root);
}

for (const pkg of packages) {
  const cwd = resolve(root, 'packages', pkg.id);
  const manifest = JSON.parse(await readFile(resolve(cwd, 'package.json'), 'utf8'));
  await access(resolve(cwd, 'dist', `${pkg.entry}.cjs`));
  if (pkg.id === 'vscode') await access(resolve(cwd, 'dist/server.cjs'));
  for (const section of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const [name, version] of Object.entries(manifest[section] ?? {})) {
      if (name.startsWith('@anana/') || /^(workspace:|file:|link:)/.test(String(version))) {
        throw new Error(`${manifest.name} cannot publish private dependency ${name}`);
      }
    }
  }
  run(['npm', 'pack', '--ignore-scripts', '--pack-destination', artifacts], cwd);
}
