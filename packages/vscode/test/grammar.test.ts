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
  return Object.assign(tokens, { depth: (state as unknown as { depth: number }).depth });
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
    expect(scopeOf(source, 'List', 1)).toContain('entity.name.tag.ananascript');
  });

  test('scene items and keywords', () => {
    const source = `scene Budget() on command("Budget") {\n  state spent: Money = Money(0) with persist\n  on mount { if x is not set { stop } }\n}`;
    expect(scopeOf(source, 'Budget')).toContain('entity.name.type.class.ananascript');
    expect(scopeOf(source, 'state')).toContain('storage.modifier.ananascript');
    expect(scopeOf(source, 'mount')).toContain('keyword.control.hook.ananascript');
    expect(scopeOf(source, 'set')).toContain('constant.language.ananascript');
    expect(scopeOf(source, 'with')).toContain('keyword.control.ananascript');
    expect(scopeOf(source, 'persist')).toContain('keyword.control.modifier.ananascript');
  });

  test('inline scene items and multi-line modifier lists', () => {
    const inline = `scene X { state a: Number = 1; load b = 2; view { } }`;
    expect(scopeOf(inline, 'state')).toContain('storage.modifier.ananascript');
    expect(scopeOf(inline, 'load')).toContain('storage.modifier.ananascript');
    expect(scopeOf(inline, 'view')).toContain('storage.type.view.ananascript');
    const source = `  load rows = fetch(q) with\n    debounce(300.milliseconds), // why\n    cache(5.minutes)\n  on\n  every(1.minutes) { }`;
    expect(scopeOf(source, 'debounce')).toContain('keyword.control.modifier.ananascript');
    expect(scopeOf(source, 'cache')).toContain('keyword.control.modifier.ananascript');
    expect(scopeOf(source, 'milliseconds')).toContain('variable.other.property.ananascript');
    expect(scopeOf(source, ' why')).toContain('comment.line.double-slash.ananascript');
    expect(scopeOf(source, 'every')).toContain('keyword.control.hook.ananascript');
  });

  test('partial modifier lists recover at the next construct', () => {
    const tokens = tokenize(grammar, `  state a: Text = "" with \n  load b = fetch(x) with debounce(\n  view { }\n}`);
    const scope = (text: string) => tokens.find((token) => token.text === text)?.scopes ?? [];
    expect(scope('load')).toContain('storage.modifier.ananascript');
    expect(scope('view')).toContain('storage.type.view.ananascript');
    expect(tokens.depth).toBe(1);
  });

  test('contextual words stay ordinary outside their context', () => {
    const source = `let persist = debounce(state) + view.cache\nlet to = up + all\nlet s = "with persist" // with cache\ncomponent C(on mount: Text) { }`;
    expect(scopeOf(source, 'persist')).toContain('variable.other.declaration.ananascript');
    expect(scopeOf(source, 'debounce')).toContain('entity.name.function.ananascript');
    expect(scopeOf(source, 'cache')).toContain('variable.other.property.ananascript');
    expect(scopeOf(source, 'to')).toContain('variable.other.declaration.ananascript');
    for (const word of ['state', ' up ', ' all', 'mount'])
      expect(scopeOf(source, word).some((scope) => scope.startsWith('keyword'))).toBe(false);
    expect(scopeOf(source, 'with persist').at(-1)).toBe('string.quoted.double.ananascript');
    expect(scopeOf(source, ' with cache').at(-1)).toBe('comment.line.double-slash.ananascript');
    const waits = `wait until d up to 5.minutes\nwait for any jobs`;
    for (const word of ['until', 'up', 'to', 'any'])
      expect(scopeOf(waits, word)).toContain('keyword.control.ananascript');
  });

  test('only decoded escapes are escapes; method calls', () => {
    const source = `let a = "\\u0041 \\n \\{x}"\nlet r: List<Text> = items.sum(.amount)`;
    expect(scopeOf(source, '\\u0041 ')).toEqual(['source.ananascript', 'string.quoted.double.ananascript']);
    expect(scopeOf(source, '\\n')).toContain('constant.character.escape.ananascript');
    expect(scopeOf(source, 'x')).toContain('meta.template.expression.ananascript');
    expect(scopeOf(source, 'sum')).toContain('entity.name.function.member.ananascript');
  });

  test('multi-line component modifiers are not hooks; scene hooks still are', () => {
    const source = `component C(\n  on\n  mount: () => Unit,\n  bind\n  v: Text, n: Number = f(1)) {\n}\nscene S {\n  on\n  mount { }\n}`;
    expect(scopeOf(source, 'on')).toContain('storage.modifier.ananascript');
    expect(scopeOf(source, 'bind')).toContain('storage.modifier.ananascript');
    expect(scopeOf(source, '  mount').some((scope) => scope.includes('hook'))).toBe(false);
    expect(scopeOf(source, 'on', 1)).toContain('keyword.control.ananascript');
    expect(scopeOf(source, 'mount', 0)).toContain('keyword.control.hook.ananascript');
    expect(tokenize(grammar, source).depth).toBe(1);
  });

  test('angle brackets keep operator and operand scopes', () => {
    const source = `let r = f(A<B-1, C>d)`;
    expect(scopeOf(source, '<')).toContain('keyword.operator.comparison.ananascript');
    expect(scopeOf(source, '-')).toContain('keyword.operator.arithmetic.ananascript');
    expect(scopeOf(source, '1')).toContain('constant.numeric.ananascript');
  });

  test('nested parentheses, comments and contextual names inside the new contexts', () => {
    const nested = `load rows = fetch(q) with debounce(delay(300.milliseconds)) /* why */, cache(5.minutes)`;
    expect(scopeOf(nested, 'cache')).toContain('keyword.control.modifier.ananascript');
    const named = `load rows = fetch(q) with debounce(\n  state.delay\n), cache(5.minutes)`;
    expect(scopeOf(named, 'cache')).toContain('keyword.control.modifier.ananascript');
    const params = `component C(n: Number = f(g(1)),\n  on\n  mount: () => Unit) {}\ncomponent D(on mount /* handler */ : () => Unit, on /* e */ show: () => Unit) {}`;
    const tokens = tokenize(grammar, params);
    expect(tokens.filter((t) => t.text === 'on').every((t) => t.scopes.includes('storage.modifier.ananascript'))).toBe(true);
    expect(tokens.some((t) => t.scopes.includes('keyword.control.hook.ananascript'))).toBe(false);
    expect(tokens.depth).toBe(1);
  });

  test('comment-separated keyword phrases and inline scene items', () => {
    const waits = `wait /* a */ until ready up /* b */ to 5.minutes\nwait for /* c */ any jobs\nwait\n  until d\nlet all = 1\nwait all\nautomation a() with /* x */ activation(x) on command("y") { }`;
    for (const [word, nth] of [['until', 0], ['up', 0], ['to', 0], ['any', 0], ['until', 1], ['activation', 0]] as const)
      expect(scopeOf(waits, word, nth)).toContain('keyword.control.ananascript');
    expect(scopeOf(waits, ' all').some((scope) => scope.startsWith('keyword'))).toBe(false);
    const scene = `scene X { /* s */ state n: Number = 0; /* l */ load rows = fetch(q); /* v */ view { } }`;
    expect(scopeOf(scene, 'state')).toContain('storage.modifier.ananascript');
    expect(scopeOf(scene, 'load')).toContain('storage.modifier.ananascript');
    expect(scopeOf(scene, 'view')).toContain('storage.type.view.ananascript');
  });

  test('phrase markers release their operands; bind defaults stay values', () => {
    const waits = `wait upto\nwait until until\nwait for any any\nwait for all all`;
    const keyword = (text: string, nth: number) => scopeOf(waits, text, nth).some((scope) => scope.startsWith('keyword'));
    expect(scopeOf(waits, 'upto')).toEqual(['source.ananascript']);
    expect([keyword('until', 0), keyword('until', 1)]).toEqual([true, false]);
    expect([keyword('any', 0), keyword('any', 1), keyword('all', 0), keyword('all', 1)]).toEqual([true, false, true, false]);
    const params = `component C(n: Number = bind\n) {}\ncomponent D(/*c*/bind\n  v: Text) {}`;
    expect(scopeOf(params, ' bind')).toEqual(['source.ananascript']);
    expect(scopeOf(params, 'bind')).toContain('storage.modifier.ananascript');
  });

  test('comments adjacent to with, { and ;', () => {
    const load = `load rows = fetch(q) with /* why\n  continued */ debounce(300.milliseconds), cache(5.minutes)`;
    expect(scopeOf(load, 'debounce')).toContain('keyword.control.modifier.ananascript');
    expect(scopeOf(load, 'cache')).toContain('keyword.control.modifier.ananascript');
    const scene = `scene X {/*s*/state n: Number = 0;/*l*/load rows = fetch(q);/*v*/view { } }`;
    expect(scopeOf(scene, 'state')).toContain('storage.modifier.ananascript');
    expect(scopeOf(scene, 'load')).toContain('storage.modifier.ananascript');
    expect(scopeOf(scene, 'view')).toContain('storage.type.view.ananascript');
    expect(scopeOf(scene, 's')).toContain('comment.block.ananascript');
  });

  test('backslash line continuation keeps one string; {{ stays literal', () => {
    const source = `let text = "first\\\nsecond {{x}} {name}"\nlet paired = "a\\\\\nlet z = text`;
    const tokens = tokenize(grammar, source);
    expect(scopeOf(source, 'second ')).toContain('string.quoted.double.ananascript');
    expect(scopeOf(source, 'x')).not.toContain('meta.template.expression.ananascript');
    expect(scopeOf(source, 'name')).toContain('meta.template.expression.ananascript');
    expect(scopeOf(source, 'let', 2)).toEqual(['source.ananascript', 'storage.type.ananascript']);
    expect(tokens.depth).toBe(1);
  });

  test('wait prefixes close before their operand', () => {
    const source = `wait for any until\nwait for until\nwait /* c */\n  for /* d */ all jobs\nfor all in jobs { }\nfor any /* c */, index in jobs { }\nfor all, index in jobs { }\nuntil`;
    const keyword = (text: string, nth: number) => scopeOf(source, text, nth).some((scope) => scope.startsWith('keyword'));
    expect([keyword('any', 0), keyword('all', 0)]).toEqual([true, true]);
    expect(scopeOf(source, 'any ')).toEqual(['source.ananascript']);
    expect(scopeOf(source, 'all ')).toEqual(['source.ananascript']);
    expect(scopeOf(source, 'all', 1)).toEqual(['source.ananascript']);
    const untils = tokenize(grammar, source).filter((t) => t.text.trim() === 'until');
    expect(untils.map((t) => t.scopes.length)).toEqual([1, 1, 1]);
    expect(tokenize(grammar, source).depth).toBe(1);
  });

  test('qualified tag names may contain whitespace and line breaks', () => {
    const source = `scene Demo {view {<ui . Panel title = "a > b" ><ui.\nText text = "Hello" /><>{x}</></ ui .Panel\n  >}}\nlet z = 1`;
    const tokens = tokenize(grammar, source);
    const tag = (text: string, nth = 0) => scopeOf(source, text, nth).includes('entity.name.tag.ananascript');
    expect([tag('ui . Panel'), tag('Text'), tag('ui'), tag('Panel')]).toEqual([true, true, true, true]);
    expect(scopeOf(source, 'title')).toContain('entity.other.attribute-name.ananascript');
    expect(scopeOf(source, 'a > b')).toContain('string.quoted.double.ananascript');
    expect(scopeOf(source, 'x')).toContain('meta.embedded.expression.ananascript');
    expect(scopeOf(source, 'let')).toEqual(['source.ananascript', 'storage.type.ananascript']);
    expect(tokens.depth).toBe(1);
    const split = tokenize(grammar, `view {<ui.Panel><ui.Text /></ui\n . Panel >}\nlet z = 1`);
    expect(split.filter((t) => t.scopes.includes('entity.name.tag.ananascript')).map((t) => t.text)).toEqual(['ui.Panel', 'ui.Text', 'ui', 'Panel']);
    expect(split.find((t) => t.text === 'let')?.scopes).toEqual(['source.ananascript', 'storage.type.ananascript']);
    expect(split.depth).toBe(1);
  });
});
