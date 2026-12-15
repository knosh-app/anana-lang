import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, resolve, relative } from 'node:path';
import { tmpdir } from 'node:os';

// Copy the static-tooling and isolated spec-conformance dependency closures.
// Selected fragments cut application/server dependencies at their declaration boundaries.
const root = resolve(import.meta.dir, '../../..');
const manifestPath = resolve(root, 'packages/language/provenance.json');
const patchPath = resolve(root, 'packages/language/patches/authoring.patch');
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
if (process.argv.includes('--verify')) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  for (const file of manifest.files) {
    if (hash(readFileSync(resolve(root, file.destination), 'utf8')) !== file.snapshotSHA256) throw new Error(`Unrecorded snapshot change: ${file.destination}. Run --capture-patch against the pinned source.`);
  }
  if (hash(readFileSync(patchPath, 'utf8')) !== manifest.authoringPatchSHA256) throw new Error('Unrecorded authoring patch change.');
  console.log(`Verified ${manifest.files.length} snapshot file hashes and the authoring patch at ${manifest.revision}.`);
  process.exit(0);
}
const sourceRoot = resolve(process.argv.find((arg) => arg.startsWith('--source='))?.slice(9) ?? '../anana');
const check = process.argv.includes('--check');
const capture = process.argv.includes('--capture-patch');
const requestedRevision = process.argv.find((arg) => arg.startsWith('--revision='))?.slice(11);
const revision = execFileSync('git', ['rev-parse', requestedRevision ?? 'HEAD'], { cwd: sourceRoot, encoding: 'utf8' }).trim();
if (capture && JSON.parse(readFileSync(manifestPath, 'utf8')).revision !== revision) throw new Error('Capture local patches against the pinned upstream revision.');
const entrypoints = {
  static: ['ananascript/language-service.ts', 'ananascript/formatter.ts', 'extensions.ts'],
  conformance: ['ananascript/interpreter.ts', 'formulas.ts'],
};
const entries = [...entrypoints.static, ...entrypoints.conformance];
const records: { source: string; destination: string; sourceSHA256: string; baseSnapshotSHA256: string; snapshotSHA256: string; selection?: string }[] = [];
const seen = new Set<string>();
const bases = new Map<string, string>();
function fragment(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  if (from < 0 || to < 0) throw new Error(`Snapshot boundary changed: ${start}`);
  return source.slice(from, to);
}
function selected(file: string, source: string): { text: string; selection?: string } {
  if (file === 'extensions.ts') return {
    text: "import { z } from 'zod';\nimport type { ScriptValue } from './ananascript/types';\n" + fragment(source, 'export const extensionIdSchema', 'export const extensionBundleSchema'),
    selection: 'Extension manifest validation and its exact structural dependencies only.',
  };
  if (file === 'scenes/protocol.ts') return {
    text: "import type { ScriptType, ScriptValue, SourceRange } from '../ananascript/types';\n" + fragment(source, 'export interface SceneBinding', 'export type PatchOp') + fragment(source, 'export interface SceneLimits', 'export type SceneNavigation'),
    selection: 'SceneBinding, ViewNode, SceneTree, SceneLimits and sceneLimits metadata; no server protocol or transport.',
  };
  if (file === 'calendar.ts') return {
    text: fragment(source, '/** A real calendar date', '/** Supply active'),
    selection: 'isCalendarDate and isCalendarTimestamp only.',
  };
  if (file === 'page-lifecycle.ts') return {
    text: "import type { Page } from './types';\n\n" + fragment(source, '/** A local move', '/** Derive visible lifecycle changes'),
    selection: 'Exact hasHiddenPageRemoval helper used by FormulaResolver; excludes Bootstrap/application lifecycle derivation.',
  };
  // Keep the upstream Pick alias's implicit index compatibility with FormulaRecord.
  if (file === 'types.ts') return {
    text: fragment(source, 'export type Access', 'export interface User') + fragment(source, 'export interface PropertyOption', 'export interface PageDetail') +
      'export type PersonSummary = {\n' + fragment(source, 'export interface User {', '  preferences: UserPreferences;').split('\n').slice(1).join('\n') + '};\n',
    selection: 'Exact Page dependency types and PersonSummary type alias (the expanded source Pick<User> projection).',
  };
  return { text: source };
}
function copy(file: string) {
  if (seen.has(file)) return;
  seen.add(file);
  const sourcePath = resolve(sourceRoot, 'src/shared', file);
  const source = requestedRevision
    ? execFileSync('git', ['show', `${revision}:src/shared/${file}`], { cwd: sourceRoot, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
    : readFileSync(sourcePath, 'utf8');
  const { text, selection } = selected(file, source);
  const destination = `packages/language/src/snapshot/${file}`;
  const target = resolve(root, destination);
  records.push({ source: `src/shared/${file}`, destination, sourceSHA256: hash(source), baseSnapshotSHA256: hash(text), snapshotSHA256: hash(text), selection });
  bases.set(destination, text);
  if (!check && !capture) {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  for (const match of text.matchAll(/(?:from\s+|import\s*)['"]([^'"]+)['"]/g)) {
    const specifier = match[1]!;
    if (!specifier.startsWith('.')) continue;
    const dependency = relative(resolve(sourceRoot, 'src/shared'), resolve(dirname(sourcePath), `${specifier}.ts`));
    if (dependency.startsWith('..')) throw new Error(`Application dependency escaped snapshot: ${dependency}`);
    copy(dependency);
  }
}
entries.forEach(copy);
records.sort((a, b) => a.source.localeCompare(b.source));
if (check) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const drift = records.filter((record) => !manifest.files.some((saved: typeof record) => saved.source === record.source && saved.sourceSHA256 === record.sourceSHA256));
  if (drift.length || revision !== manifest.revision) throw new Error(`Upstream drift at ${revision}: ${drift.map((record) => record.source).join(', ')}`);
  for (const file of manifest.files) {
    if (!existsSync(resolve(root, file.destination))) throw new Error(`Missing snapshot: ${file.destination}`);
  }
  console.log(`Snapshot source matches ${revision} (${records.length} files). Local authoring additions are tracked in patches/.`);
} else {
  if (capture) {
    const temporary = mkdtempSync(resolve(tmpdir(), 'anana-snapshot-'));
    let patch = '';
    try {
      for (const [destination, text] of bases) {
        const base = resolve(temporary, 'base.ts');
        writeFileSync(base, text);
        const diff = spawnSync('diff', ['-u', '-L', `a/${destination}`, '-L', `b/${destination}`, base, resolve(root, destination)], { encoding: 'utf8' });
        if (diff.status !== 0 && diff.status !== 1) throw new Error(diff.stderr || 'Could not capture snapshot patch.');
        patch += diff.stdout;
      }
      mkdirSync(dirname(patchPath), { recursive: true });
      writeFileSync(patchPath, patch);
    } finally { rmSync(temporary, { recursive: true, force: true }); }
  } else if (existsSync(patchPath)) {
    execFileSync('git', ['apply', '--whitespace=nowarn', patchPath], { cwd: root, stdio: 'inherit' });
  }
  for (const record of records) record.snapshotSHA256 = hash(readFileSync(resolve(root, record.destination), 'utf8'));
  const authoringPatchSHA256 = existsSync(patchPath) ? hash(readFileSync(patchPath, 'utf8')) : undefined;
  writeFileSync(manifestPath, JSON.stringify({ repository: 'https://github.com/knosh-app/anana', revision, license: 'MIT', entrypoints, authoringPatchSHA256, files: records }, null, 2) + '\n');
  console.log(`Recorded ${records.length} semantic snapshot files and the local authoring patch.`);
}
