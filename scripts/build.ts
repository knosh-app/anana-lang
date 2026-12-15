import { chmod, copyFile, mkdir, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, type BuildOptions } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const target = process.argv[2] ?? 'all';
if (!['all', 'lsp', 'vscode'].includes(target)) {
  throw new Error('Usage: bun scripts/build.ts [lsp|vscode]');
}

const options: BuildOptions = {
  absWorkingDir: root,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  sourcemap: 'linked',
  sourcesContent: false,
  legalComments: 'linked',
  logLevel: 'info',
  alias: { '@anana/language': resolve(root, 'packages/language/src/index.ts') },
};

async function prepare(directory: string) {
  const output = resolve(root, directory);
  await rm(output, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  await copyFile(resolve(root, 'LICENSE'), resolve(output, 'LICENSE'));
}

async function buildServer(outfile: string) {
  await build({
    ...options,
    entryPoints: ['packages/lsp/src/server.ts'],
    outfile,
  });
  await chmod(resolve(root, outfile), 0o755);
}

if (target === 'all' || target === 'lsp') {
  await prepare('packages/lsp/dist');
  await buildServer('packages/lsp/dist/server.cjs');
}

if (target === 'all' || target === 'vscode') {
  await prepare('packages/vscode/dist');
  await Promise.all([
    build({
      ...options,
      entryPoints: ['packages/vscode/src/extension.ts'],
      outfile: 'packages/vscode/dist/extension.cjs',
      external: ['vscode'],
    }),
    buildServer('packages/vscode/dist/server.cjs'),
  ]);
}
