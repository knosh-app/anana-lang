import { ScriptError } from './errors';
import type { ScriptSourceInput, ScriptSourceSet } from './types';

export const scriptSourceLimits = Object.freeze({
  files: 64,
  fileChars: 100_000,
  bytes: 1_048_576,
  pathChars: 1024,
});

function invalid(message: string): never {
  throw new ScriptError([
    { code: 'source_set', message, severity: 'error', from: 0, to: 0, line: 1, column: 1 },
  ]);
}

/** Package paths are exact, portable and never resolve against the machine filesystem. */
export function canonicalScriptPath(path: string): string {
  if (
    !path ||
    !path.isWellFormed() ||
    path.startsWith('/') ||
    path.includes('\\') ||
    /[\u0000-\u001f\u007f-\u009f:]/.test(path)
  )
    invalid(`Invalid package source path "${path}".`);
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.length) invalid(`Source path "${path}" escapes the package root.`);
      parts.pop();
    } else parts.push(part);
  }
  if (!parts.length) invalid('A source path must identify a file.');
  const canonical = parts.join('/');
  if (canonical.length > scriptSourceLimits.pathChars)
    invalid(`Source paths cannot exceed ${scriptSourceLimits.pathChars} characters.`);
  return canonical;
}

export function normalizeScriptSource(input: ScriptSourceInput): ScriptSourceSet {
  if (typeof input === 'string') input = { entry: 'main.ana', files: { 'main.ana': input } };
  if (
    !input ||
    typeof input.entry !== 'string' ||
    !input.files ||
    typeof input.files !== 'object' ||
    Array.isArray(input.files)
  )
    invalid('A source set needs an entry path and a file map.');
  const paths = Object.keys(input.files);
  if (!paths.length || paths.length > scriptSourceLimits.files)
    invalid(`A source set must contain 1–${scriptSourceLimits.files} files.`);
  const files: Record<string, string> = Object.create(null);
  const encoder = new TextEncoder();
  let bytes = 0;
  for (const path of paths.sort()) {
    const canonical = canonicalScriptPath(path);
    if (canonical !== path) invalid(`Source path "${path}" is not canonical; use "${canonical}".`);
    const source = input.files[path];
    if (typeof source !== 'string') invalid(`Source "${path}" must contain text.`);
    if (source.length > scriptSourceLimits.fileChars)
      invalid(`Source "${path}" exceeds 100,000 characters.`);
    bytes += encoder.encode(source).length;
    if (bytes > scriptSourceLimits.bytes) invalid('The source set exceeds 1 MiB of UTF-8 text.');
    files[path] = source;
  }
  const entry = canonicalScriptPath(input.entry);
  if (entry !== input.entry)
    invalid(`Entry path "${input.entry}" is not canonical; use "${entry}".`);
  if (!Object.hasOwn(files, entry)) invalid(`Entry source "${entry}" is missing.`);
  return Object.freeze({ entry, files: Object.freeze(files) });
}

export function resolveScriptImport(
  source: ScriptSourceSet,
  importer: string,
  specifier: string,
): string {
  if (!specifier.startsWith('./') && !specifier.startsWith('../'))
    invalid(`Unknown built-in module "${specifier}". Package imports must start with ./ or ../.`);
  const directory = importer.slice(0, importer.lastIndexOf('/') + 1);
  const path = canonicalScriptPath(directory + specifier);
  if (!Object.hasOwn(source.files, path))
    invalid(`Module "${specifier}" imported by "${importer}" is missing (${path}).`);
  return path;
}

/** Canonical graph identity includes the entry, every path, and every source byte. */
export function scriptSourceIdentity(input: ScriptSourceInput): string {
  const source = normalizeScriptSource(input);
  const bytes = new TextEncoder().encode(
    JSON.stringify([source.entry, ...Object.entries(source.files)]),
  );
  let first = 2166136261;
  let second = 5381;
  for (const byte of bytes) {
    first = Math.imul(first ^ byte, 16777619);
    second = Math.imul(second, 33) ^ byte;
  }
  return `${bytes.length.toString(36)}-${(first >>> 0).toString(36)}-${(second >>> 0).toString(36)}`;
}
