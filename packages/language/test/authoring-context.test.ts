import { expect, test } from 'bun:test';
import { analyzeDocument, contextualWords, parseScriptForAuthoring } from '../src';

const head = 'let ui = @import("core.ui")\nlet { command } = @import("core.triggers")\n';
const at = (marked: string) => {
  const offset = marked.indexOf('|');
  return { offset, document: analyzeDocument(marked.slice(0, offset) + marked.slice(offset + 1)) };
};
const labels = (marked: string) => {
  const { offset, document } = at(marked);
  return document.completionAt(offset).map((item) => item.label);
};
const hover = (marked: string) => {
  const { offset, document } = at(marked);
  return document.hoverAt(offset)?.contents.join('\n');
};

test('hover resolves the character under the pointer, including the first character', () => {
  const source = 'let { round } = @import("std.math")\nlet t = "abc"\nround(3)\nt.length';
  const document = analyzeDocument(source);
  for (const word of ['round(3)', 'length'])
    expect(document.hoverAt(source.indexOf(word))?.contents[0]).toContain(word.split('(')[0]);
  expect(document.hoverAt(source.indexOf('.length'))).toBeUndefined();
});

test('contextual words hover from AST position and stay ordinary as bindings', () => {
  const source = `${head}let mount = 1
component C(bind value: Text, on saved: () => Unit) { <ui.Separator /> }
scene S {
  state a: Text = "" with persist
  load b = 1 with debounce(1.seconds), cache(5.minutes)
  action go() { let j = async { 1 }; wait for j }
  on mount { mount }
  view { <ui.Panel title="x" /> }
}`;
  const document = analyzeDocument(source);
  const doc = (needle: string, delta = 0) => document.hoverAt(source.indexOf(needle) + delta)?.contents.join('\n');
  expect(doc('persist')).toContain('host-managed');
  expect(doc('cache(')).toContain('cache(duration: Duration)');
  expect(doc('mount {')).toContain('scene frame mounts');
  expect(doc('mount }')).toContain('mount: Number');
  expect(doc('bind value')).toContain('binding parameter');
  expect(doc('on saved')).toContain('event parameter');
  expect(doc('for j')).toContain('Job');
  const parsed = parseScriptForAuthoring(source);
  const words = contextualWords(parsed.program, parsed.tokens).map((item) => item.word);
  expect(words).toEqual(['bind', 'on', 'persist', 'debounce', 'cache', 'for', 'on', 'mount']);
});

test('completion offers only the legal contextual words', () => {
  const view = '\n view { <ui.Panel title="a" /> } }';
  expect(labels(`${head}scene S { state x: Number = 1 with |${view}`)).toEqual(['persist']);
  expect(labels(`${head}scene S { load x = 1 with debounce(1.seconds), |${view}`)).toEqual(['cache']);
  expect(labels(`${head}scene S { on |${view}`)).toEqual(['mount', 'show', 'hide', 'every', 'unmount']);
  expect(labels(`${head}component C(|) { <ui.Separator /> }`)).toEqual(['bind', 'on']);
  expect(labels(`${head}automation a() on | { }`)).toEqual(['command']);
  expect(labels('let x: | = 1')).toContain('Number');
});

test('partial attribute names and directives complete from the catalogue', () => {
  const scene = (attributes: string) =>
    `${head}scene S { state v: Text = ""\n view { <ui.Panel title="a"><ui.TextField title="t" ${attributes} /></ui.Panel> } }`;
  expect(labels(scene('bind:|'))).toEqual(['bind:value']);
  expect(labels(scene('pl|'))).toContain('placeholder');
  expect(hover(`${head}scene S { view { <ui.Panel t|itle="a" /> } }`)).toContain('Optional property of `<ui.Panel>`');
});

test('interpolations complete and hover the embedded symbol', () => {
  expect(labels('let name = "a"\nlet t = "hi {na|}"')).toContain('name');
  expect(hover('let name = "a"\nlet t = "hi {|name}"')).toBe('```ananascript\nname: Text\n```');
  expect(labels('let name = "a"\nlet t = "hi {name.|}"')).toContain('trim');
  expect(labels('let xs = [1]\nlet t = "{xs.map((n) => n).|}"')).toContain('sum');
  expect(hover('let name = "a"\nlet t = "hi {|name.}"')).toBeUndefined();
});

test('activation is a generic named static option list, not an ordinary call', () => {
  const head = 'let { command } = @import("core.triggers")\nlet { Percentage } = @import("std.data")\nlet count = 1\n';
  const automation = (options: string) => `${head}automation a() with activation(${options}) on command("x") { }`;
  expect(analyzeDocument(automation('rate: Percentage(12)')).diagnostics).toEqual([]);
  const signature = at(automation('|'));
  expect(signature.document.signatureHelpAt(signature.offset)?.signatures[0]?.label).toBe('activation(name: value, ...)');
  expect(labels(automation('|'))).toEqual([]);
  const values = labels(automation('rate: |'));
  expect(values).toContain('Percentage');
  expect(values).not.toContain('count');
  expect(values).not.toContain('if');
  expect(hover(automation('|rate: Percentage(12)'))).toContain('rate: Percent');
  expect(labels(`${head}automation a() with | on command("x") { }`)).toEqual(['activation']);
  expect(hover(`${head}let activation = 1\nlet b = activation|`)).toContain('activation: Number');
});

test('edits and queries respect AST ownership, nested token streams and pointer boundaries', () => {
  const panel = ' view { <ui.Panel title="x" /> } }';
  // Scene item words are offered only between items, never in bodies or initializers.
  expect(labels(`${head}scene S { action go() { | }${panel}`)).toContain('let');
  expect(labels(`${head}scene S { on show { | }${panel}`)).not.toContain('state');
  expect(labels(`${head}type Config { count: Number }\nscene S { state v: Config = { |count: 1 }${panel}`)).toContain('count');
  expect(labels(`${head}scene S on | command("x") {${panel}`)).toEqual(['command']);
  // Renaming an attribute keeps its authored value.
  const rename = at(`${head}scene S { state v: Text = ""\n view { <ui.TextField title="t" bind:va|lue={v} /> } }`);
  const item = rename.document.completionAt(rename.offset).find((entry) => entry.label === 'bind:value');
  expect(item?.insertText).toBe('bind:value');
  expect(item?.range.to).toBe(rename.offset + 'lue'.length);
  // Nested interpolation completes and calls inside its own token stream.
  const nested = at('let name = "x"\nlet t = "Outer {\'Inner {na|me}\'}"');
  const word = nested.document.completionAt(nested.offset).find((entry) => entry.label === 'name');
  expect(word?.range).toEqual({ from: nested.offset - 2, to: nested.offset + 2 });
  const call = at('let { round } = @import("std.math")\nlet t = "{round(|1.2)}"');
  expect(call.document.signatureHelpAt(call.offset)?.signatures[0]?.label).toContain('round(value: Number)');
  // Punctuation and comments never borrow the neighbouring symbol.
  expect(hover('let name = "x"\nname|.length')).toBeUndefined();
  expect(hover('let name = "x"\nname /* c */ |is Text')).toContain('Test a value');
  expect(hover('let name = "x"\nname |/* c */ is Text')).toBeUndefined();
  expect(labels('let name = "x"\nlet t = "{name /* c| */ + name}"')).toEqual([]);
});

test('static and trigger positions keep every legal qualified candidate and alias', () => {
  const docs = 'let { command } = @import("core.triggers")\nlet docs = @import("core.documents")\n';
  const members = labels(`${docs}automation a() with activation(rate: docs.|document("page-id")) on command("x") {}`);
  expect(members).toContain('document');
  expect(members).not.toContain('read_document');
  const aliases = 'let first = @import("core.triggers")\nlet second = @import("core.triggers")\n';
  expect(labels(`${aliases}automation a() on | first.command("x") {}`)).toEqual(['first', 'second']);
});

test('receiver hovers keep public contract names, real specializations and shared summaries', () => {
  const doc = 'let { document } = @import("core.documents")\nlet x = document("a").|add(title: "t")';
  expect(hover(doc)).toContain('→ DocumentRef');
  expect(hover('let xs = [1]\nlet m = xs.|map((v) => v)')).toContain('→ List<Number>');
  expect(hover('let xs = [1]\nlet n = xs.|length')).toContain('The number of items.');
  expect(labels('let name = "🍍"; let message = "Hello {na|')).toContain('name');
});

test('attribute completion edits never swallow a following attribute', () => {
  const head = 'let ui = @import("core.ui")\nscene S { state spent: Money? = empty\n action reset() { spent = empty }\n view { <ui.Panel title="p">';
  const tail = '</ui.Panel> } }';
  const apply = (markup: string, label: string, fill: string, clean = true) => {
    const { offset, document } = at(head + markup + tail);
    const item = document.completionAt(offset).find((entry) => entry.label === label)!;
    const source = head + markup.replace('|', '') + tail;
    const edited = source.slice(0, item.range.from) + item.insertText.replace('${1}', fill) + source.slice(item.range.to);
    if (clean) expect(analyzeDocument(edited).diagnostics).toEqual([]);
    return edited.slice(head.length, edited.length - tail.length);
  };
  expect(apply('<ui.MoneyField title="t" bind:| commit="blur" />', 'bind:value', 'spent')).toBe(
    '<ui.MoneyField title="t" bind:value={spent} commit="blur" />',
  );
  expect(apply('<ui.MoneyField title="t" bind: va|lue={spent} commit="blur" />', 'bind:value', '')).toBe(
    '<ui.MoneyField title="t" bind:value={spent} commit="blur" />',
  );
  expect(apply('<ui.Actions><ui.Action on:| title="t" /></ui.Actions>', 'on:press', 'reset')).toBe(
    '<ui.Actions><ui.Action on:press={reset} title="t" /></ui.Actions>',
  );
  expect(apply('<ui.MoneyField title="t" bind: | commit="blur" />', 'bind:value', 'spent')).toBe(
    '<ui.MoneyField title="t" bind:value={spent} commit="blur" />',
  );
  expect(apply('<ui.Actions><ui.Action on: | title="Save" /></ui.Actions>', 'on:press', 'reset')).toBe(
    '<ui.Actions><ui.Action on:press={reset} title="Save" /></ui.Actions>',
  );
  expect(apply('<ui.MoneyField title="t" bind: |commit="blur" />', 'bind:value', 'spent')).toBe(
    '<ui.MoneyField title="t" bind:value={spent} commit="blur" />',
  );
  // `>` inside a quoted value or an expression does not end the tag header.
  expect(apply('<ui.MoneyField title="a > b" disabled={(spent ?? 0) > 0} pla|ceholder="" />', 'placeholder', '')).toBe(
    '<ui.MoneyField title="a > b" disabled={(spent ?? 0) > 0} placeholder="" />',
  );
  // A valid existing directive is renamed in place, keeping its value.
  expect(apply('<ui.MoneyField title="t" bind: |value={spent} />', 'bind:value', '')).toBe(
    '<ui.MoneyField title="t" bind:value={spent} />',
  );
  expect(apply('<ui.MoneyField title="t" b|ind: value={spent} />', 'bind:value', '')).toBe(
    '<ui.MoneyField title="t" bind:value={spent} />',
  );
  expect(apply('<ui.Actions><ui.Action title="t" on: |press={reset} /></ui.Actions>', 'on:press', '')).toBe(
    '<ui.Actions><ui.Action title="t" on:press={reset} /></ui.Actions>',
  );
  expect(labels(`${head}<ui.MoneyField |title="t" />${tail}`)).not.toContain('title');
  // Unknown attributes the user wrote are kept even though the catalogue rejects them.
  expect(apply('<ui.MoneyField title="t" bind: |mystery="x" />', 'bind:value', 'spent', false)).toBe(
    '<ui.MoneyField title="t" bind:value={spent} mystery="x" />',
  );
  expect(apply('<ui.MoneyField title="t" |commit="blur" />', 'placeholder', '"p"')).toBe(
    '<ui.MoneyField title="t" placeholder={"p"} commit="blur" />',
  );
});

test('named-argument hover uses the overload chosen for the call', () => {
  const money = 'let { round } = @import("std.math")\nlet { Money } = @import("std.data")\n';
  expect(hover(`${money}round(|value: Money(1))`)).toContain('value: Money');
});

test('named arguments, modifier signatures and Text.replace are described', () => {
  expect(hover('action f(alpha: Number, beta: Text = "") { alpha }\nf(1, |beta: "x")')).toContain('beta?: Text');
  const { offset, document } = at(`${head}scene S { load x = 1 with debounce(|)\n view { <ui.Panel title="a" /> } }`);
  expect(document.signatureHelpAt(offset)?.signatures[0]?.label).toBe('debounce(duration: Duration) → Unit');
  const replace = at('"a".replace(|)');
  expect(replace.document.signatureHelpAt(replace.offset)?.signatures[0]?.label).toBe(
    'replace(pattern: Text, replacement: Text) → Text',
  );
});
