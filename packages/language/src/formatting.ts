import { formatScript } from './snapshot/ananascript/formatter';
import { parseScriptForAuthoring } from './snapshot/ananascript/parser';
import type { ScriptSourceSet } from './snapshot/ananascript/types';

/** Preserve every comment. With comments, only normalize leading indentation. */
export function formatDocument(source: string, sources?: ScriptSourceSet): string {
  const parsed = parseScriptForAuthoring(source);
  if (parsed.diagnostics.length) return source;
  const eol = /\r\n|\r|\n/.exec(source)?.[0] ?? '\n';
  if (!parsed.comments.length) return formatScript({ ...parsed.program, sourceSet: sources }).replace(/\r\n|\r|\n/g, eol);
  const lines = [...source.matchAll(/([^\r\n]*)(\r\n|\r|\n|$)/g)].filter((line) => line[0].length);
  let depth = 0;
  return lines.map((match) => {
    const line = match[1]!;
    const start = match.index;
    const end = start + match[0].length;
    const tokens = parsed.tokens.filter((token) => token.from >= start && token.from < end && token.kind !== 'semi');
    const leadingClose = ['}', ']', ')'].includes(tokens[0]?.text ?? '');
    const indent = Math.max(0, depth - Number(leadingClose));
    for (const token of tokens) {
      if (['{', '[', '('].includes(token.text)) depth++;
      if (['}', ']', ')'].includes(token.text)) depth = Math.max(0, depth - 1);
    }
    // A multiline string/comment body is authored text, not indentation trivia.
    const insideText = [...parsed.tokens, ...parsed.comments].some((range) => range.from < start && range.to > start);
    if (insideText) return line;
    return line.trim() ? '  '.repeat(indent) + line.trimStart().trimEnd() : '';
  }).join(eol).trimEnd() + eol;
}
