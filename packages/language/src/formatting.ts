import { layoutSource, type FormatOptions } from './source-layout';
import { parseScript, parseScriptForAuthoring } from './snapshot/ananascript/parser';
import { diagnostic, ScriptError } from './snapshot/ananascript/errors';
import type { ScriptProgram, ScriptSourceSet, ModuleDeclaration } from './snapshot/ananascript/types';

export type { FormatOptions } from './source-layout';

/** Strict, value-preserving formatting. Invalid options throw RangeError; syntax/meaning failures carry ScriptError diagnostics. */
export function formatDocument(source: string, sources?: ScriptSourceSet, options: FormatOptions = {}): string {
  const tabWidth = options.tabWidth === undefined ? 2 : options.tabWidth;
  if (!Number.isSafeInteger(tabWidth) || tabWidth < 1) {
    throw new RangeError('tabWidth must be a positive integer.');
  }
  const useTabs = options.useTabs ?? false;
  if (options.blankLineBeforeMarkup !== undefined && typeof options.blankLineBeforeMarkup !== 'boolean') {
    throw new RangeError('blankLineBeforeMarkup must be a boolean.');
  }
  const blankLineBeforeMarkup = options.blankLineBeforeMarkup ?? false;
  const entry = sources?.entry ?? 'main.ana';
  const input = { entry, files: { ...sources?.files, [entry]: source } };
  const original = parseScript(input);
  const parsed = parseScriptForAuthoring(source);
  const eol = /\r\n|\r|\n/.exec(source)?.[0] ?? '\n';
  let formatted: string;
  let checked: ScriptProgram;
  try {
    formatted = layoutSource(source, parsed, eol, { useTabs, tabWidth, blankLineBeforeMarkup });
    checked = parseScript({ ...input, files: { ...input.files, [entry]: formatted } });
  } catch (error) {
    if (!(error instanceof ScriptError)) throw error;
    throw new ScriptError(error.diagnostics.map((item) => diagnostic(
      source,
      'format_syntax',
      `Formatter generated invalid source at ${item.path ?? entry}:${item.line}:${item.column}: ${item.message} The source was not modified.`,
      { from: 0, to: 0, path: entry },
    )));
  }
  if (JSON.stringify(meaning(original)) !== JSON.stringify(meaning(checked))) {
    throw new ScriptError([diagnostic(source, 'format_semantics', 'Formatting would change the program. The source was not modified.', { from: 0, to: 0, path: entry })]);
  }
  return formatted;
}

/** Preserve values and ordering; omit only source text and source-location metadata. */
function meaning(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(meaning);
  if (!value || typeof value !== 'object') return value;
  const node = value as Record<string, unknown>;
  const located = typeof node.from === 'number' && typeof node.to === 'number';
  const container = node.kind === 'program' || node.kind === 'module';
  const result: Record<string, unknown> = Object.create(null);
  for (const [key, child] of Object.entries(node)) {
    if (located && ['from', 'to', 'path'].includes(key)) continue;
    if (node.kind === 'program' && ['source', 'sourceSet', 'files'].includes(key)) continue;
    if (container && ['declarations', 'modules', 'body'].includes(key)) continue;
    result[key] = meaning(child);
  }
  if (container) {
    const program = value as ScriptProgram | ModuleDeclaration;
    const items = [...program.declarations, ...(program.modules ?? []), ...program.body.steps];
    result.items = items.sort((left, right) => left.from - right.from).map(meaning);
  }
  return result;
}
