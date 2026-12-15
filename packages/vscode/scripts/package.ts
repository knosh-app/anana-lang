/**
 * Packages the root-built bundles (`bun run build`): stages a Marketplace manifest (npm's
 * scoped name is not a valid extension name) and writes the VSIX into
 * packages/vscode/artifacts (shipped in the npm tarball) and <root>/artifacts.
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const packageDir = path.resolve(import.meta.dir, '..');
const root = path.resolve(packageDir, '../..');
const stageDir = path.join(root, '.groundwork/tmp/vscode-vsix');
const manifest = JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
const vsixName = `anana-vscode-${manifest.version}.vsix`;
const packageVsix = path.join(packageDir, 'artifacts', vsixName);
const staged = [
  'dist',
  'syntaxes',
  'snippets',
  'language-configuration.json',
  'README.md',
  'LICENSE',
];

function run(command: string, args: string[], cwd: string) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} exited with ${result.status}.`);
}

function stage() {
  rmSync(stageDir, { recursive: true, force: true });
  for (const entry of staged)
    cpSync(path.join(packageDir, entry), path.join(stageDir, entry), { recursive: true });
  const { devDependencies, dependencies, scripts, files, bin, publishConfig, ...rest } = manifest;
  writeFileSync(
    path.join(stageDir, 'package.json'),
    `${JSON.stringify({ ...rest, name: 'anana-vscode', publisher: 'knosh' }, null, 2)}\n`,
  );
}

for (const bundle of ['dist/extension.cjs', 'dist/server.cjs'])
  if (!existsSync(path.join(packageDir, bundle)))
    throw new Error(`Missing packages/vscode/${bundle}. Run bun run build first.`);
stage();
const vsce = createRequire(path.join(packageDir, 'package.json')).resolve('@vscode/vsce/vsce');
rmSync(path.dirname(packageVsix), { recursive: true, force: true });
mkdirSync(path.dirname(packageVsix), { recursive: true });
run('node', [vsce, 'package', '--no-dependencies', '--out', packageVsix], stageDir);
mkdirSync(path.join(root, 'artifacts'), { recursive: true });
cpSync(packageVsix, path.join(root, 'artifacts', vsixName));
console.log(`Packaged ${path.relative(root, packageVsix)} and artifacts/${vsixName}`);
