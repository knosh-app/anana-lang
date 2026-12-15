import { formatScript } from './snapshot/ananascript/formatter';
import { parseScript, parseScriptForAuthoring } from './snapshot/ananascript/parser';
import { diagnostic, ScriptError } from './snapshot/ananascript/errors';
import type { ScriptProgram, ScriptSourceSet, ModuleDeclaration } from './snapshot/ananascript/types';

/** Strict, value-preserving formatting. Failures carry located ScriptError diagnostics. */
export function formatDocument(source: string, sources?: ScriptSourceSet): string {
  const entry = sources?.entry ?? 'main.ana';
  const input = { entry, files: { ...sources?.files, [entry]: source } };
  const original = parseScript(input);
  const parsed = parseScriptForAuthoring(source);
  const eol = /\r\n|\r|\n/.exec(source)?.[0] ?? '\n';
  let formatted: string;
  let checked: ScriptProgram;
  try {
    if (parsed.comments.length) formatted = indentWithComments(source, parsed, eol);
    else formatted = formatScript(original).replace(/\r\n|\r|\n/g, eol);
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

function indentWithComments(source: string, parsed: ReturnType<typeof parseScriptForAuthoring>, eol: string): string {
  const lines = [...source.matchAll(/([^\r\n]*)(\r\n|\r|\n|$)/g)].filter((line) => line[0].length);
  let depth = 0;
  const formatted = lines.map((match) => {
    const line = match[1]!;
    const start = match.index;
    const end = start + match[0].length;
    const tokens = parsed.tokens.filter((token) => token.from >= start && token.from < end && token.kind !== 'semi');
    const leadingClose = tokens[0]?.kind === 'symbol' && ['}', ']', ')'].includes(tokens[0].text);
    const indent = Math.max(0, depth - Number(leadingClose));
    for (const token of tokens) {
      if (token.kind !== 'symbol') continue;
      if (['{', '[', '('].includes(token.text)) depth++;
      if (['}', ']', ')'].includes(token.text)) depth = Math.max(0, depth - 1);
    }
    // A multiline string/comment body is authored text, not indentation trivia.
    const insideText = [...parsed.tokens, ...parsed.comments].some((range) => range.from < start && range.to > start);
    if (insideText || !line.trim()) return match[0];
    return '  '.repeat(indent) + line.trimStart() + match[2];
  }).join('');
  return /[\r\n]$/.test(formatted) ? formatted : formatted + eol;
}
