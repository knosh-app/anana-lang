import { expect, test } from 'bun:test';
import { analyzeScript, analyzeScriptForAuthoring } from '../src/snapshot/ananascript/analyzer';
import { parseScript, parseScriptForAuthoring } from '../src/snapshot/ananascript/parser';
import { executeScript } from '../src/snapshot/ananascript/interpreter';
import { formatDocument } from '../src/formatting';

function authoring(source: string) {
  const parsed = parseScriptForAuthoring(source);
  expect(parsed.diagnostics).toEqual([]);
  return analyzeScriptForAuthoring(parsed.program);
}

test('collection callbacks share implicit index scope and numeric second inputs with execution', async () => {
  const source = 'let index = "outer"\nlet positions: List<Number> = [10, 20].map(. + index)\npositions';
  expect(analyzeScript(source).diagnostics).toEqual([]);
  const facts = authoring(source);
  expect(facts.diagnostics).toEqual([]);
  const index = [...facts.expressions.values()].find((fact) => fact.node.from === source.indexOf('index)'));
  expect(index?.type.name).toBe('Number');
  expect(index?.scope.bindings.get('index')?.origin).toBeUndefined();
  expect((await executeScript(source, { preview: true })).result).toEqual([10, 21]);

  const named = 'let positions: List<Number> = ["a", "b"].map((item, index) => index)\npositions';
  expect(analyzeScript(named).diagnostics).toEqual([]);
  expect(authoring(named).diagnostics).toEqual([]);
  expect((await executeScript(named, { preview: true })).result).toEqual([0, 1]);

  const ordinary = 'let combine: (Number, Text) => Text = (value, label) => label\ncombine(1, "ok")';
  expect(analyzeScript(ordinary).diagnostics).toEqual([]);
  expect(authoring(ordinary).diagnostics).toEqual([]);
});

test('writable places retain variable and field facts while computed indices remain reads', () => {
  const source = 'let count = 1\ncount = count + 1\nlet rows = [{ count: 1 }]\nlet position = 0\nrows[position].count = 2';
  expect(analyzeScript(source).diagnostics).toEqual([]);
  const facts = authoring(source);
  const writes = [...facts.expressions.values()].filter((fact) => fact.write);
  expect(writes.map((fact) => source.slice(fact.node.from, fact.node.to)).sort()).toEqual([
    'count', 'rows', 'rows[position]', 'rows[position].count',
  ]);
  const count = writes.find((fact) => fact.node.kind === 'variable' && fact.node.name === 'count');
  expect(count?.scope.bindings.get('count')?.origin?.from).toBe(0);
  const position = [...facts.expressions.values()].find((fact) => fact.node.from === source.lastIndexOf('position'));
  expect(position?.type.name).toBe('Number');
  expect(position?.write).toBeUndefined();
});

test('invalid binding places retain their read facts and callable signatures', () => {
  for (const value of ['" x ".trim()', 'row?.title', '"x"']) {
    const source = `let ui = @import("core.ui")
scene S { state row: { title: Text }? = empty
view { <ui.Panel><ui.TextField title="T" bind:value={${value}}/></ui.Panel> } }`;
    const facts = authoring(source);
    const from = source.indexOf(`bind:value={${value}`) + 'bind:value={'.length;
    const fact = [...facts.expressions.values()].find((item) => item.node.from === from && item.node.to === from + value.length);
    expect(facts.diagnostics?.some((item) => item.code === 'binding_place')).toBe(true);
    expect(fact).toBeDefined();
    expect(fact?.write).toBeUndefined();
    if (value.includes('trim')) expect(fact?.signatures?.map((item) => item.name)).toEqual(['trim']);
  }
});

test('unknown assignment roots retain a located diagnostic without duplicating plain assignment errors', () => {
  const member = 'missing.x = 1';
  expect(analyzeScript(member).diagnostics).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: 'unknown', from: 0, to: 7, message: "There's no value named missing." }),
  ]));
  expect(authoring(member).diagnostics?.filter((item) => item.code === 'unknown')).toHaveLength(1);
  const plain = 'missing = 1';
  expect(analyzeScript(plain).diagnostics.map((item) => item.code)).toEqual(['assign']);
  const facts = authoring(plain);
  expect(facts.diagnostics?.map((item) => item.code)).toEqual(['assign']);
  const value = [...facts.expressions.values()].find((item) => item.node.from === plain.indexOf('1'));
  expect(value?.expected).toBeUndefined();
});

test('only the direct collection callback receives item and numeric index parameter types', async () => {
  const nested = '["a"].map(item => ((a, b) => a + b)(item, "y"))';
  expect(analyzeScript(nested).diagnostics).toEqual([]);
  expect(authoring(nested).diagnostics).toEqual([]);
  expect((await executeScript(nested, { preview: true })).result).toEqual(['ay']);
  const lexical = '[10, 20].map(item => (() => index)())';
  expect(analyzeScript(lexical).diagnostics).toEqual([]);
  expect(authoring(lexical).diagnostics).toEqual([]);
  expect((await executeScript(lexical, { preview: true })).result).toEqual([0, 1]);
});

test('scene state and forwarded component bindings record writable lexical identities', () => {
  const source = `let ui = @import("core.ui")
component Editor(bind value: Text) { <ui.TextField title="Value" bind:value={value}/> }
scene Example {
  state title: Text = "Ready"
  action clear() { title = "" }
  view { <ui.Panel><Editor bind:value={title}/></ui.Panel> }
}`;
  expect(analyzeScript(source).diagnostics).toEqual([]);
  const facts = authoring(source);
  expect(facts.diagnostics).toEqual([]);
  const writes = [...facts.expressions.values()].filter((fact) => fact.write && fact.node.kind === 'variable');
  expect(writes.map((fact) => source.slice(fact.node.from, fact.node.to)).sort()).toEqual(['title', 'title', 'value']);
  for (const fact of writes) {
    if (fact.node.kind !== 'variable') continue;
    const binding = fact.scope.bindings.get(fact.node.name);
    expect(binding?.origin).toBeDefined();
    expect(binding?.storage).toBe(fact.node.name === 'title' ? 'state' : 'bind');
  }
});

test('type tests and structural annotation fields retain exact parser-owned source ranges', () => {
  const source = 'module library { type Row { title: Text } }\ntype Row { title: Text }\naction match(value: Any): Boolean { value is not Row }\nlet data = { title: "One" }\ndata is library.Row\naction read(row: { title: Text }): Text { row.title }';
  const parsed = parseScriptForAuthoring(source);
  expect(parsed.diagnostics).toEqual([]);
  const tests = [source.indexOf('Row }\nlet'), source.indexOf('library.Row')];
  for (const from of tests) expect(parsed.typeRanges.some((range) => range.from === from)).toBe(true);
  const read = parsed.program.declarations.find((declaration) => declaration.name === 'read');
  if (read?.kind !== 'action') throw new Error('Missing read action');
  const range = read.parameters[0]?.type.fieldRanges?.title;
  expect(range).toEqual({ from: source.lastIndexOf('title: Text }'), to: source.lastIndexOf('title: Text }') + 5 });
  expect(source.slice(range!.from, range!.to)).toBe('title');
});

test('interpolation tokens retain UTF-16 offsets without overlapping the formatter token stream', () => {
  const source = 'action label(value: Number): Number { value }\r\n"🍍 Result {label(value: 2)} {[1, 2].map(value => value + 1)}"';
  const parsed = parseScriptForAuthoring(source);
  expect(parsed.diagnostics).toEqual([]);
  expect(parsed.interpolations).toHaveLength(2);
  expect(parsed.embeddedTokens.filter((token) => token.text === 'value').map((token) => token.from)).toEqual([
    source.indexOf('value: 2'), source.indexOf('value =>'), source.indexOf('value +'),
  ]);
  expect(parsed.tokens.filter((token) => token.kind === 'ident' && token.text === 'value')).toHaveLength(2);
  for (const token of parsed.embeddedTokens) expect(source.slice(token.from, token.to)).toBe(token.text);
  expect(authoring(source).diagnostics).toEqual([]);

  const nested = parseScriptForAuthoring('"Outer {"Inner {value}"}"');
  expect(nested.interpolations).toHaveLength(2);
  expect(nested.embeddedTokens.some((token) => token.text === 'value')).toBe(true);
});

test('interpolation comments keep exact query ranges outside the formatter comment stream', async () => {
  const source = '// outer\nlet name = "x"\n"🍍 {name /* comment */ + name}"';
  const parsed = parseScriptForAuthoring(source);
  const comment = { from: source.indexOf('/*'), to: source.indexOf('*/') + 2 };
  expect(parsed.comments).toEqual([{ from: 0, to: '// outer'.length }]);
  expect(parsed.embeddedComments).toEqual([comment]);
  expect(parsed.interpolations[0]?.comments).toEqual([comment]);
  expect(parsed.interpolations[0]?.recovered).toBeUndefined();
  expect((await executeScript(source, { preview: true })).result).toBe('🍍 xx');

  const trailing = 'let name = "x"\n"{name /* comment */}"';
  expect(parseScriptForAuthoring(trailing).interpolations[0]?.recovered).toBeUndefined();
  expect((await executeScript(trailing, { preview: true })).result).toBe('x');
  const commentSyntax = 'let name = "x"\n"{name /* } "\n comment */}"';
  expect(parseScriptForAuthoring(commentSyntax).diagnostics).toEqual([]);
  expect((await executeScript(commentSyntax, { preview: true })).result).toBe('x');
  const incomplete = 'let name = "x"\n"{name. /* comment */}"';
  const recovered = parseScriptForAuthoring(incomplete);
  expect(recovered.comments).toEqual([]);
  expect(recovered.interpolations[0]?.recovered).toBe(true);
  expect(recovered.embeddedComments).toEqual([
    { from: incomplete.indexOf('/*'), to: incomplete.indexOf('*/') + 2 },
  ]);
  expect(recovered.interpolations[0]?.comments).toEqual(recovered.embeddedComments);
  expect(parseScriptForAuthoring('/* closed */').diagnostics).toEqual([]);
  expect(parseScriptForAuthoring('/* unclosed').diagnostics.some((item) => item.code === 'comment')).toBe(true);
});

test('unterminated strings report located errors and retain bounded tokens instead of being formatted', () => {
  const sources = [
    'let value = "🍍',
    'let value = "tail\\',
    'let value = "tail\\"',
    'let value = "first\nsecond"',
    'let value = "first\r\nsecond"',
    '"{"inner"}',
    '"{"inner\n}"',
    'let ui = @import("core.ui")\nscene S { view { <ui.Panel title="broken',
  ];
  for (const source of sources) {
    const parsed = parseScriptForAuthoring(source);
    const token = parsed.tokens.find((item) => item.kind === 'string' && item.unterminated);
    expect(token).toBeDefined();
    expect(parsed.tokens.every((item) => item.from >= 0 && item.to <= source.length)).toBe(true);
    expect(analyzeScript(source).diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'string', from: token!.from, to: token!.to }),
    ]));
    expect(parsed.diagnostics.some((item) => item.code === 'string')).toBe(true);
    expect(() => formatDocument(source)).toThrow();
  }
  const escaped = 'let value = "first\\nsecond"\nvalue';
  expect(analyzeScript(escaped).diagnostics).toEqual([]);
  const continued = ['let value = "first\\', 'second"', 'value'].join('\n');
  expect(analyzeScript(continued).diagnostics).toEqual([]);
  expect(analyzeScript('"{"inner"}"').diagnostics).toEqual([]);
  expect(analyzeScript(String.raw`"say \"hi\""`).diagnostics).toEqual([]);
  const escapedBrace = 'let name = "x"\n"\\{name}"';
  expect(analyzeScript(escapedBrace).diagnostics).toEqual([]);
  expect(parseScriptForAuthoring(escapedBrace).interpolations[0]?.recovered).toBeUndefined();
});

test('an unfinished interpolation retains its complete UTF-16 prefix and query scope through EOF', () => {
  const source = 'let name = "🍍"; let message = "Hello {na';
  const parsed = parseScriptForAuthoring(source);
  const token = parsed.tokens.findLast((item) => item.kind === 'string');
  const interpolation = parsed.interpolations[0]!;
  expect(token).toMatchObject({ unterminated: true, to: source.length });
  expect(parsed.diagnostics.some((item) => item.code === 'string')).toBe(true);
  expect(interpolation).toMatchObject({ recovered: true, from: source.lastIndexOf('na'), to: source.length });
  expect(interpolation.tokens).toEqual([
    expect.objectContaining({ kind: 'ident', text: 'na', from: source.lastIndexOf('na'), to: source.length }),
  ]);
  expect(parsed.embeddedTokens).toEqual([]);
  const facts = analyzeScriptForAuthoring(parsed.program, {}, [interpolation.expression]);
  expect(facts.expressions.get(interpolation.expression)?.scope.bindings.get('name')?.type.name).toBe('Text');
  expect(facts.expressions.get(interpolation.expression)?.recovered).toBe(true);
});

test('embedded parser metadata includes annotations, keyword context and literal-preserving recovery', () => {
  const typed = '"{(value: Number) => value}"';
  const parsed = parseScriptForAuthoring(typed);
  expect(parsed.typeRanges.some((range) => typed.slice(range.from, range.to) === 'Number')).toBe(true);
  const wait = parseScriptForAuthoring('"{wait until 09:30}"');
  expect(wait.keywordContexts.some((context) => context.word === 'until')).toBe(true);

  const incomplete = '"Before {row.} after"';
  const recovered = parseScriptForAuthoring(incomplete);
  expect(recovered.embeddedTokens).toEqual([]);
  expect(recovered.interpolations[0]?.recovered).toBe(true);
  expect(recovered.interpolations[0]?.expression.kind).toBe('member');
  expect(recovered.interpolations[0]?.tokens.map((token) => token.text)).toEqual(['row', '.']);
  expect(recovered.program.body.steps[0]).toMatchObject({ kind: 'expression', value: { kind: 'literal', value: 'Before {row.} after' } });
  expect(parseScript(incomplete).body.steps[0]).toMatchObject({ kind: 'expression', value: { kind: 'literal', value: 'Before {row.} after' } });
});

test('interpolation accepts a complete expression and keeps invalid token tails or missing operands literal', async () => {
  for (const segment of ['{a b}', '{}', '{a +}']) {
    const source = `let a = "first"\nlet b = "second"\n"${segment}"`;
    const parsed = parseScriptForAuthoring(source);
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.program.body.steps.at(-1)).toMatchObject({
      kind: 'expression', value: { kind: 'literal', value: segment },
    });
    expect(parsed.embeddedTokens).toEqual([]);
    expect(parsed.interpolations.every((item) => item.recovered)).toBe(true);
    expect((await executeScript(source, { preview: true })).result).toBe(segment);
  }
  const multiline = 'let a = "first"\n"{a\n}"';
  expect(parseScriptForAuthoring(multiline).interpolations[0]?.recovered).toBeUndefined();
  expect((await executeScript(multiline, { preview: true })).result).toBe('first');
});

test('recovered interpolation query facts use the enclosing scope without changing real facts or diagnostics', () => {
  const cases = [
    { source: 'let name = "a"\nlet t = "hi {name.}"', type: { name: 'Text' } },
    { source: 'let xs = [1]\nlet t = "{xs.map((n) => n).}"', type: { name: 'List', args: [{ name: 'Number' }] } },
    { source: 'let name = 1\naction title(name: Text): Text { "{name.}" }', type: { name: 'Text' } },
    { source: 'let name = 1\nlet results = ["a"].map(name => "{name.}")\nresults', type: { name: 'Text' } },
    {
      source: `let ui = @import("core.ui")
type Child { outer: Number }
scene S {
  type Child { title: Text }
  type Row { child: Child }
  state row: Row = Row { child: Child { title: "One" } }
  view { <ui.Panel title="{row.child.}"/> }
}`,
      type: { name: 'Child', fields: { title: { name: 'Text' } } },
    },
  ];
  for (const { source, type } of cases) {
    const parsed = parseScriptForAuthoring(source);
    const original = analyzeScriptForAuthoring(parsed.program);
    const program = JSON.stringify(parsed.program);
    const recovered = parsed.interpolations.filter((item) => item.recovered).map((item) => item.expression);
    expect(recovered).toHaveLength(1);
    const facts = analyzeScriptForAuthoring(parsed.program, {}, recovered);
    const member = recovered[0]!;
    if (member.kind !== 'member') throw new Error('Missing recovered member');
    expect(facts.expressions.get(member)?.recovered).toBe(true);
    expect(facts.expressions.get(member.object)?.type).toMatchObject(type);
    expect(facts.expressions.get(member.object)?.node.path).toBe('main.ana');
    expect(facts.diagnostics).toEqual(original.diagnostics);
    expect(facts.declarations).toEqual(original.declarations);
    expect(facts.statements).toEqual(original.statements);
    expect([...facts.expressions.values()].filter((fact) => fact.recovered).every((fact) => !fact.write)).toBe(true);
    expect(original.expressions.has(member)).toBe(false);
    expect(JSON.stringify(parsed.program)).toBe(program);
  }
});

test('optional members retain the possible empty result and diagnose later unsafe use', async () => {
  const source = 'action title(row: { title: Text }?): Text? { row?.title }\ntitle(empty)';
  expect(analyzeScript(source).diagnostics).toEqual([]);
  const facts = authoring(source);
  expect(facts.diagnostics).toEqual([]);
  const member = [...facts.expressions.values()].find((fact) => fact.node.kind === 'member');
  expect(member?.type).toMatchObject({ name: 'Optional', args: [{ name: 'Text' }] });
  const result = await executeScript(source, { preview: true });
  expect(result.status).toBe('succeeded');
  expect(result.result).toBeNull();

  const unsafe = 'action title(row: { title: Text }?): Text { row?.title }';
  expect(analyzeScript(unsafe).diagnostics.some((item) => item.code === 'return_type')).toBe(true);
  const chained = 'action length(row: { title: Text }?): Number { row?.title.length }';
  expect(analyzeScript(chained).diagnostics.some((item) => item.code === 'maybe_empty')).toBe(true);
  expect(analyzeScript('action title(row: { title: Text }?): Text { row.title }').diagnostics.some((item) => item.code === 'maybe_empty')).toBe(true);
});

test('try declarations are local while assignment still reaches an enclosing binding', async () => {
  const leak = 'try { let hidden = 1 } catch {}\nhidden';
  expect(analyzeScript(leak).diagnostics.some((item) => item.code === 'unknown')).toBe(true);
  expect(authoring(leak).diagnostics?.some((item) => item.code === 'unknown')).toBe(true);
  const source = 'let value = 1\ntry { let value = "inner" } catch {}\ntry { value = 2 } catch {}\nlet result: Number = value\nresult';
  expect(analyzeScript(source).diagnostics).toEqual([]);
  expect(authoring(source).diagnostics).toEqual([]);
  expect((await executeScript(source, { preview: true })).result).toBe(2);
});

test('bare automation triggers stop at their body in strict and authoring parsing', () => {
  const source = 'let { command } = @import("core.triggers")\nlet x = command("X")\nautomation A on x { let done = 1 }';
  const program = parseScript(source);
  const automation = program.declarations[0];
  expect(automation).toMatchObject({ kind: 'automation', trigger: { source: { kind: 'variable', name: 'x' } } });
  expect(analyzeScript(source).diagnostics).toEqual([]);
  expect(authoring(source).diagnostics).toEqual([]);
  expect(() => parseScript('automation A on (Trigger { title: "X" }) {}')).not.toThrow();
});

test('scene trigger metadata includes whitespace after on without changing the trigger expression range', () => {
  const source = 'let ui = @import("core.ui")\nlet { command } = @import("core.triggers")\nscene S on  command("X") { view { <ui.Panel/> } }';
  const parsed = parseScriptForAuthoring(source);
  const onEnd = source.indexOf(' on ') + ' on'.length;
  const triggerStart = source.lastIndexOf('command("X")');
  expect(parsed.diagnostics).toEqual([]);
  expect(parsed.triggerRanges[0]?.from).toBe(onEnd);
  expect(parsed.triggerRanges[0]!.from).toBeLessThan(triggerStart);
  expect(parsed.program.declarations[0]).toMatchObject({ kind: 'scene', trigger: { from: triggerStart } });
});

test('activation configuration diagnoses nonstatic or invalid values at their argument and retains valid descriptors', () => {
  const head = 'let { command } = @import("core.triggers")\nlet { Money, Percentage } = @import("std.data")\n';
  const valid = `${head}type Row { title: Text }\naction inputs(rate: Number) {}\nautomation A with activation(budget: Money("12.50"), rate: Percentage(25), schema: Row, inputs: inputs, enabled: true) on command("X") {}`;
  const analysis = analyzeScript(valid);
  expect(analysis.diagnostics).toEqual([]);
  expect(authoring(valid).diagnostics).toEqual([]);
  expect(analysis.triggers[0]?.activationConfig).toMatchObject({
    budget: { $type: 'Money', amount: '12.5' },
    rate: { $type: 'Percentage', value: '25' },
    schema: { $type: 'schema', name: 'Row' },
    inputs: { $type: 'action', name: 'inputs' },
    enabled: true,
  });
  for (const argument of ['rate: count', 'budget: Money("12.50", "GBP")']) {
    const source = `${head}let count = 1\nautomation A with activation(enabled: true, ${argument}) on command("X") {}`;
    const diagnostics = analyzeScript(source).diagnostics.filter((item) => item.code === 'activation');
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({ from: source.indexOf(argument), to: source.indexOf(argument) + argument.length, path: 'main.ana' });
    const authored = authoring(source).diagnostics?.filter((item) => item.code === 'activation');
    expect(authored).toHaveLength(1);
    expect(authored?.[0]).toMatchObject({
      from: diagnostics[0]!.from, to: diagnostics[0]!.to,
      path: 'main.ana', message: diagnostics[0]!.message,
    });
  }
});

test('Time operands after return stay distinct from newline termination and wait target types', async () => {
  const source = 'action clock(): Time { return 09:30 }\nclock()';
  expect(analyzeScript(source).diagnostics).toEqual([]);
  expect(authoring(source).diagnostics).toEqual([]);
  expect((await executeScript(source, { preview: true })).result).toEqual({ $type: 'Time', value: '09:30' });
  const newline = parseScriptForAuthoring('action clock() { return\n09:30 }');
  expect(newline.tokens.some((token) => token.kind === 'semi')).toBe(true);
  expect(newline.diagnostics.some((item) => item.code === 'after_return')).toBe(true);
  expect(analyzeScript('wait until 09:30').diagnostics).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: 'type', message: 'This is Time, but DateTime is expected.' }),
  ]));
  expect(analyzeScript('wait "later"').diagnostics.some((item) => item.code === 'type')).toBe(true);
  expect(analyzeScript('wait 1.second up to "later"').diagnostics.some((item) => item.code === 'type')).toBe(true);
  expect(analyzeScript('wait 1.second').diagnostics).toEqual([]);
  expect(analyzeScript('let { DateTime } = @import("std.data")\nwait until DateTime("2026-12-15T09:30:00Z")').diagnostics).toEqual([]);
});
