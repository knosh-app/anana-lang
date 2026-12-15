import { access, mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const artifacts = resolve(root, 'artifacts');
await mkdir(artifacts, { recursive: true });

for (const workspace of ['lsp', 'vscode']) {
  const cwd = resolve(root, 'packages', workspace);
  const manifest = JSON.parse(await readFile(resolve(cwd, 'package.json'), 'utf8'));
  await access(resolve(cwd, 'dist/server.cjs'));
  if (workspace === 'vscode') await access(resolve(cwd, 'dist/extension.cjs'));
  for (const section of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const [name, version] of Object.entries(manifest[section] ?? {})) {
      if (name.startsWith('@anana/') || /^(workspace:|file:|link:)/.test(String(version))) {
        throw new Error(`${manifest.name} cannot publish private dependency ${name}`);
      }
    }
  }
  const result = Bun.spawnSync(
    ['npm', 'pack', '--ignore-scripts', '--pack-destination', artifacts],
    { cwd, stdout: 'inherit', stderr: 'inherit' },
  );
  if (result.exitCode !== 0) {
    throw new Error(`npm pack failed for ${manifest.name} (${result.exitCode})`);
  }
}
