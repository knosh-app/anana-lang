import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const ignored = new Set(['node_modules', 'dist', 'artifacts', '.git']);

async function sourceFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (ignored.has(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await sourceFiles(path));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

const files = [
  ...await sourceFiles(resolve(root, 'packages/spec')),
  ...await sourceFiles(resolve(root, 'packages/language')),
].sort();
const hash = createHash('sha256');
for (const path of files) {
  hash.update(relative(root, path)).update('\0');
  hash.update(await readFile(path)).update('\0');
}
const fingerprint = hash.digest('hex');

if (process.argv.includes('--fingerprint')) {
  console.log(fingerprint);
} else {
  const evidence = process.env.GROUNDWORK_EVIDENCE_DIR;
  if (!evidence) throw new Error('Run spec-source-review through Groundwork.');
  const input = resolve(root, '.groundwork/tmp');
  const result = JSON.parse(await readFile(join(input, 'spec-review-result.json'), 'utf8'));
  if (result.context?.sourceFingerprint !== fingerprint) {
    console.error('The independent review fingerprint does not match the current spec and language source. Obtain the updated review before verification.');
    process.exit(2);
  }
  await mkdir(evidence, { recursive: true });
  await copyFile(join(input, 'spec-review.md'), join(evidence, 'spec-review.md'));
  await copyFile(join(input, 'spec-review-result.json'), join(evidence, 'spec-review-result.json'));
  console.log(`Retained the independent specification review for source ${fingerprint}.`);
}
