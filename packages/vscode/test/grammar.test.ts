import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import oniguruma from 'vscode-oniguruma';
import { INITIAL, Registry, parseRawGrammar, type IGrammar } from 'vscode-textmate';

const here = import.meta.dir;
const wasm = readFileSync(require.resolve('vscode-oniguruma/release/onig.wasm'));

async function loadGrammar(): Promise<IGrammar> {
  await oniguruma.loadWASM(wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength));
  const registry = new Registry({
    onigLib: Promise.resolve({
      createOnigScanner: (sources) => new oniguruma.OnigScanner(sources),
      createOnigString: (text) => new oniguruma.OnigString(text),
    }),
    loadGrammar: async () => {
      const file = path.join(here, '../syntaxes/ananascript.tmLanguage.json');
      return parseRawGrammar(readFileSync(file, 'utf8'), file);
    },
  });
  const grammar = await registry.loadGrammar('source.ananascript');
  if (!grammar) throw new Error('Grammar did not load.');
  return grammar;
}

/** Each token's text with its innermost scope, across all lines. */
function tokenize(grammar: IGrammar, source: string) {
  const tokens: { text: string; scopes: string[] }[] = [];
  let state = INITIAL;
  for (const line of source.split('\n')) {
    const result = grammar.tokenizeLine(line, state);
    for (const token of result.tokens)
      tokens.push({ text: line.slice(token.startIndex, token.endIndex), scopes: token.scopes });
    state = result.ruleStack;
  }
  return tokens;
}

const grammar = await loadGrammar();
const scopeOf = (source: string, text: string, nth = 0) =>
  tokenize(grammar, source).filter((token) => token.text === text)[nth]?.scopes ?? [];

describe('AnanaScript grammar', () => {
  test('real marketplace sources end in the root scope', () => {
    for (const name of ['release-radar.ana', 'budget-planner.ana']) {
      const source = readFileSync(path.join(here, 'fixtures', name), 'utf8');
      const tokens = tokenize(grammar, source);
      expect(tokens.at(-1)?.scopes).toEqual(['source.ananascript']);
      const markup = tokens.filter((token) => token.scopes.includes('meta.tag.ananascript'));
      expect(markup.length).toBeGreaterThan(0);
    }
  });

  test('declarations, imports and modules', () => {
    const source = `let helpers = @import('./lib/a.ana')\nexport module Helpers {\n  action clip(text: Text): Text { text }\n}\ntype Release { id: Number }`;
    expect(scopeOf(source, 'import')).toContain('keyword.control.import.ananascript');
    expect(scopeOf(source, 'Helpers')).toContain('entity.name.type.module.ananascript');
    expect(scopeOf(source, 'clip')).toContain('entity.name.function.ananascript');
    expect(scopeOf(source, 'Release')).toContain('entity.name.type.ananascript');
  });

  test('comments, strings, interpolation, escapes, numbers and times', () => {
    const source = `// note\nlet a = "Hi {name.trim()} {{x}}" /* b */\nlet t = 09:30\nlet n = 1_000.5\nwait 250.milliseconds`;
    expect(scopeOf(source, ' note')).toContain('comment.line.double-slash.ananascript');
    expect(scopeOf(source, 'name')).toContain('meta.template.expression.ananascript');
    expect(scopeOf(source, '{{')).toContain('constant.character.escape.ananascript');
    expect(scopeOf(source, ' b ')).toContain('comment.block.ananascript');
    expect(scopeOf(source, '09:30')).toContain('constant.numeric.time.ananascript');
    expect(scopeOf(source, '1_000.5')).toContain('constant.numeric.ananascript');
    expect(scopeOf(source, '250')).toContain('constant.numeric.ananascript');
    expect(scopeOf(source, 'milliseconds')).toContain('variable.other.property.ananascript');
  });

  test('markup tags, directives and embedded expressions; generics stay types', () => {
    const source = `let rows: List<Text> = []\nview {\n  <ui.List title="X" bind:search={search}>\n    {items.map(r => <ui.Action on:press={() => go(r)} />)}\n  </ui.List>\n}`;
    expect(scopeOf(source, 'List')).toContain('entity.name.type.ananascript');
    expect(scopeOf(source, 'ui.List')).toContain('entity.name.tag.ananascript');
    expect(scopeOf(source, 'bind')).toContain('keyword.other.directive.ananascript');
    expect(scopeOf(source, 'press')).toContain('entity.other.attribute-name.ananascript');
    expect(scopeOf(source, 'go')).toContain('meta.embedded.expression.ananascript');
    expect(scopeOf(source, 'ui.Action')).toContain('entity.name.tag.ananascript');
    expect(scopeOf(source, 'ui.List', 1)).toContain('entity.name.tag.ananascript');
  });

  test('scene items and keywords', () => {
    const source = `scene Budget() on command("Budget") {\n  state spent: Money = Money(0) with persist\n  on mount { if x is not set { stop } }\n}`;
    expect(scopeOf(source, 'Budget')).toContain('entity.name.type.class.ananascript');
    expect(scopeOf(source, 'state')).toContain('storage.modifier.ananascript');
    expect(scopeOf(source, 'mount')).toContain('support.function.hook.ananascript');
    expect(scopeOf(source, 'set')).toContain('constant.language.ananascript');
    expect(scopeOf(source, 'with')).toContain('keyword.control.ananascript');
  });
});
