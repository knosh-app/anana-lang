import { chmod, copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, type BuildOptions, type Metafile } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const target = process.argv[2] ?? 'all';
if (!['all', 'lsp', 'vscode'].includes(target)) {
  throw new Error('Usage: bun scripts/build.ts [lsp|vscode]');
}

const options = {
  absWorkingDir: root,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  sourcemap: 'linked',
  sourcesContent: false,
  legalComments: 'linked',
  metafile: true,
  logLevel: 'info',
  alias: { '@anana/language': resolve(root, 'packages/language/src/index.ts') },
} satisfies BuildOptions;

function dependencyDirectory(input: string): string | undefined {
  const parts = resolve(root, input).split(sep);
  const index = parts.lastIndexOf('node_modules');
  if (index < 0) return;
  const packageSegments = parts[index + 1]!.startsWith('@') ? 2 : 1;
  return parts.slice(0, index + 1 + packageSegments).join(sep);
}

async function writeThirdPartyNotices(directory: string, metafiles: Metafile[]) {
  const dependencies = new Set<string>();
  for (const metafile of metafiles) {
    for (const output of Object.values(metafile.outputs)) {
      for (const [input, contribution] of Object.entries(output.inputs)) {
        if (contribution.bytesInOutput === 0) continue;
        const dependency = dependencyDirectory(input);
        if (dependency) dependencies.add(dependency);
      }
    }
  }

  const notices: string[] = [];
  for (const dependency of dependencies) {
    const manifest = JSON.parse(await readFile(resolve(dependency, 'package.json'), 'utf8'));
    const entries = await readdir(dependency, { withFileTypes: true });
    const licenseFiles = entries
      .filter(entry => entry.isFile() && /^(?:licen[cs]e|copying|notice)(?:[._-].*)?$/i.test(entry.name))
      .map(entry => entry.name)
      .sort();
    if (licenseFiles.length === 0) {
      throw new Error(`Missing installed license text for bundled dependency ${manifest.name}@${manifest.version}`);
    }
    const texts = await Promise.all(licenseFiles.map(async name => {
      const text = await readFile(resolve(dependency, name), 'utf8');
      return `--- ${name} ---\n${text.trimEnd()}`;
    }));
    notices.push(`${manifest.name}@${manifest.version}\n\n${texts.join('\n\n')}`);
  }
  const text = `Third-party notices\n\n${notices.sort().join('\n\n========================================\n\n')}\n`;
  await writeFile(resolve(root, directory, 'THIRD_PARTY_NOTICES.txt'), text);
}

async function prepare(directory: string) {
  const output = resolve(root, directory);
  await rm(output, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  await copyFile(resolve(root, 'LICENSE'), resolve(output, 'LICENSE'));
}

async function buildServer(outfile: string) {
  const result = await build({
    ...options,
    entryPoints: ['packages/lsp/src/server.ts'],
    outfile,
  });
  await chmod(resolve(root, outfile), 0o755);
  return result.metafile;
}

if (target === 'all' || target === 'lsp') {
  await prepare('packages/lsp/dist');
  const server = await buildServer('packages/lsp/dist/server.cjs');
  await writeThirdPartyNotices('packages/lsp/dist', [server]);
}

if (target === 'all' || target === 'vscode') {
  await prepare('packages/vscode/dist');
  const [extension, server] = await Promise.all([
    build({
      ...options,
      entryPoints: ['packages/vscode/src/extension.ts'],
      outfile: 'packages/vscode/dist/extension.cjs',
      external: ['vscode'],
    }),
    buildServer('packages/vscode/dist/server.cjs'),
  ]);
  await writeThirdPartyNotices('packages/vscode/dist', [extension.metafile, server]);
}
