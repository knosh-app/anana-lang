import { z } from 'zod';
import {
  canonicalScriptPath,
  normalizeScriptSource,
  scriptSourceLimits,
} from './ananascript/source-set';
import type { ScriptSourceInput, ScriptSourceSet } from './ananascript/types';

const sourceTag = 'ananascript-source-set:2\n';
export const scriptPathSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine((path) => {
    try {
      return canonicalScriptPath(path) === path;
    } catch {
      return false;
    }
  }, 'Use a canonical package source path.');
const sourceShape = z
  .object({
    entry: scriptPathSchema,
    files: z.record(scriptPathSchema, z.string().max(scriptSourceLimits.fileChars)),
  })
  .strict();

export const scriptSourceSetSchema = sourceShape.transform((input, context): ScriptSourceSet => {
  try {
    return normalizeScriptSource(input);
  } catch (error) {
    context.addIssue({
      code: 'custom',
      message: error instanceof Error ? error.message : 'Invalid source set.',
    });
    return z.NEVER;
  }
});
export const scriptSourceInputSchema = z.union([
  z.string().max(scriptSourceLimits.fileChars),
  scriptSourceSetSchema,
]);

/** An explicit envelope keeps immutable revision TEXT distinct from ordinary source text. */
export function encodeScriptSource(input: ScriptSourceInput): string {
  return sourceTag + JSON.stringify(normalizeScriptSource(input));
}

export function decodeScriptSource(stored: string): ScriptSourceSet {
  if (!stored.startsWith(sourceTag)) return normalizeScriptSource(stored);
  return scriptSourceSetSchema.parse(JSON.parse(stored.slice(sourceTag.length)));
}

export function updateScriptSource(
  current: ScriptSourceSet,
  input?: ScriptSourceInput,
): ScriptSourceSet {
  if (input === undefined) return current;
  if (typeof input !== 'string') return normalizeScriptSource(input);
  return normalizeScriptSource({
    entry: current.entry,
    files: { ...current.files, [current.entry]: input },
  });
}

/** Security identity: never substitute the interpreter's noncryptographic fingerprint. */
export async function hashScriptSource(input: ScriptSourceInput): Promise<string> {
  const source = normalizeScriptSource(input);
  const paths = Object.keys(source.files).sort();
  const identity = [source.entry, ...paths.map((path) => [path, source.files[path]])];
  const bytes = new TextEncoder().encode(JSON.stringify(identity));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
