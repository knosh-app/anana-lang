import { expect, test } from 'bun:test';
import { SemanticProject, analyzeDocument, analyzeScript, formatDocument, parseScript, ScriptError, type FormatOptions } from '../src';

test('declarations, shadowed locals, named arguments and cross-file modules have lexical identity', () => {
  const files = {
    'main.ana': `let library = @import("./lib.ana")
let outer = 1
action run(outer: Number) {
  if true { let outer = "inside"; outer }
  library.twice(value: outer)
}
run(outer: outer)`,
    'lib.ana': `export module library {
  type Row { title: Text }
  action twice(value: Number): Number { value * 2 }
}`,
  };
  const project = new SemanticProject({ entry: 'main.ana', files });
  expect(project.diagnostics).toEqual([]);
  const call = files['main.ana'].indexOf('twice');
  const definition = project.definition('main.ana', call);
  expect(definition?.path).toBe('lib.ana');
  expect(definition?.selection.from).toBe(files['lib.ana'].indexOf('twice'));
  expect(project.rename('main.ana', call, 'double').map((edit) => edit.path).sort()).toEqual(['lib.ana', 'main.ana']);
  const inner = files['main.ana'].indexOf('outer }');
  const innerEdits = project.rename('main.ana', inner, 'inner');
  expect(innerEdits).toHaveLength(2);
  expect(innerEdits.every((edit) => edit.from > files['main.ana'].indexOf('if true') && edit.to <= inner + 5)).toBe(true);
  const parameter = files['main.ana'].indexOf('outer: Number');
  expect(project.references('main.ana', parameter).map((item) => files[item.path as keyof typeof files].slice(item.from, item.to))).toEqual(['outer', 'outer', 'outer']);
  const argument = files['main.ana'].indexOf('value:');
  expect(project.definition('main.ana', argument)?.selection.from).toBe(files['lib.ana'].indexOf('value:'));
});

test('type fields, inferred record fields, import aliases and annotation references navigate', () => {
  const source = `type Row { title: Text }
action title(row: Row): Text { row.title }
let record = { count: 1, total: 2 }
record.count
let { title: get_title } = @import("./lib.ana")
get_title("hi")`;
  const project = new SemanticProject({ entry: 'main.ana', files: { 'main.ana': source, 'lib.ana': 'export module lib { action title(value: Text): Text { value } }' } });
  expect(project.definition('main.ana', source.indexOf('row.title') + 4)?.selection.from).toBe(source.indexOf('title: Text'));
  expect(project.definition('main.ana', source.indexOf('row: Row') + 5)?.selection.from).toBe(source.indexOf('Row'));
  expect(project.definition('main.ana', source.indexOf('record.count') + 7)?.selection.from).toBe(source.indexOf('count:'));
  expect(() => project.rename('main.ana', source.indexOf('record.count') + 7, 'total')).toThrow('already has');
  expect(project.definition('main.ana', source.lastIndexOf('get_title'))?.selection.from).toBe(source.indexOf('get_title'));
  expect(project.definition('main.ana', source.indexOf('{ title: get_title') + 2)?.path).toBe('lib.ana');
});

test('imported diagnostics retain the actual source path and UTF-16 offsets', () => {
  const files = { 'main.ana': 'let library = @import("./lib.ana")\nlibrary.bad()', 'lib.ana': 'export module library {\n action bad(): Number {\n  let emoji = "🍍"\n  missing\n }\n}' };
  const project = new SemanticProject({ entry: 'main.ana', files });
  const diagnostic = project.document('main.ana').diagnostics.find((item) => item.message.includes('missing'));
  expect(diagnostic?.path).toBe('lib.ana');
  expect(diagnostic?.from).toBe(files['lib.ana'].indexOf('missing'));
});

test('existing recovery supplies inferred dot, import, scene prop, hover and signature completions', () => {
  const source = 'type Row { title: Text, done: Boolean }\naction view(rows: List<Row>) { rows.filter(.do';
  const document = analyzeDocument(source);
  expect(document.completionAt(source.length).map((item) => item.label)).toContain('done');
  const imported = 'let util = @import("std.';
  expect(analyzeDocument(imported).completionAt(imported.length).map((item) => item.label)).toContain('std.data');
  const markup = 'let ui = @import("core.ui")\nscene Example { view { <ui.Action '; 
  expect(analyzeDocument(markup).completionAt(markup.length).map((item) => item.label)).toContain('on:press');
  const call = 'action sum(left: Number, right: Number): Number { left + right }\nsum(1, 2)';
  const authoring = analyzeDocument(call);
  expect(authoring.hoverAt(call.lastIndexOf('sum') + 1)?.contents.join('')).toContain('Number');
  expect(authoring.signatureHelpAt(call.lastIndexOf('2'))?.activeParameter).toBe(1);
});

test('formatting retains comments and produces valid source', () => {
  const source = '// Keep this\naction add(a: Number): Number {\nreturn a + 1 // and this\n}';
  const formatted = formatDocument(source);
  expect(formatted).toContain('// Keep this');
  expect(formatted).toContain('  return a + 1 // and this');
  expect(analyzeScript(formatted).diagnostics).toEqual([]);
  expect(formatDocument('let x=1\nx+2')).toBe('let x = 1\n\nx + 2\n');
  const project = {
    entry: 'main.ana',
    files: {
      'main.ana': 'let lib=@import("./lib.ana")\nlib.twice(2)',
      'lib.ana': 'export module Lib { action twice(value: Number): Number { value * 2 } }',
    },
  };
  expect(formatDocument(project.files['main.ana'], project)).toContain('lib.twice(2)');
});

test('formatting tracks CRLF offsets and preserves document line endings', () => {
  const source = '// Keep this\r\naction value() {\r\nlet x = 1\r\nx\r\n}\r\n';
  expect(formatDocument(source)).toBe('// Keep this\r\naction value() {\r\n  let x = 1\r\n  x\r\n}\r\n');
  expect(formatDocument('let x=1\r\nx+2')).toBe('let x = 1\r\n\r\nx + 2\r\n');
});

test('formatting separates optional, generic and union fields and preserves authored type names', () => {
  const source = 'type Row { title: Text?, tags: List<Text>, choice: Text | Number?, state: "open" | List<Text>, page: { target: DocumentRef? }, done: Boolean }';
  const formatted = formatDocument(source);
  expect(formatted).toBe(`type Row {
  title: Text?,
  tags: List<Text>,
  choice: Text | Number?,
  state: "open" | List<Text>,
  page: { target: DocumentRef? },
  done: Boolean
}
`);
  expect(formatDocument(formatted)).toBe(formatted);
});

test('formatting refuses syntax recovery with a located error', () => {
  let failure: unknown;
  try { formatDocument('let x ='); } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(ScriptError);
  expect((failure as ScriptError).diagnostics[0]).toMatchObject({ path: 'main.ana', line: 1, column: 8, severity: 'error' });
});

test('formatting a full scene preserves authored syntax and gives nested code a readable layout', () => {
  const source = `let{Money}=@import("std.data")
let{command}=@import("core.triggers")
let ui=@import("core.ui")
type Entry {amount:Money,note:Text?}
component Labels(amount:Money) {
<ui.Text value="Budget"/>
<ui.Text value="{amount}"/>
}
scene Budget on command("Budget") {
state budget:Money=Money(5000) with persist
state spent:Money=Money(0) with persist

action remaining():Money {budget-spent}
view {
// Keep this explanation.
let left=if spent>Money(0){budget-spent}else{budget}
let entry=Entry {
amount:left,
note:"https://example.test/{left}"
}
<ui.Panel title="Budget"
description={entry.note}>
<Labels amount={left}/>
<ui.Text value={ [1,2].map((value)=>{
let next=value+1
next*2 // Keep this calculation.
}) }/>
</ui.Panel>
}
}`;
  const expected = `let { Money } = @import("std.data")
let { command } = @import("core.triggers")
let ui = @import("core.ui")

type Entry {
  amount: Money,
  note: Text?
}

component Labels(amount: Money) {
  <ui.Text value="Budget" />
  <ui.Text value="{amount}" />
}

scene Budget on command("Budget") {
  state budget: Money = Money(5000) with persist
  state spent: Money = Money(0) with persist

  action remaining(): Money { budget - spent }

  view {
    // Keep this explanation.
    let left = if spent > Money(0) { budget - spent } else { budget }
    let entry = Entry {
      amount: left,
      note: "https://example.test/{left}"
    }
    <ui.Panel
      title="Budget"
      description={entry.note}
    >
      <Labels amount={left} />
      <ui.Text
        value={[1, 2].map((value) => {
          let next = value + 1
          next * 2 // Keep this calculation.
        })}
      />
    </ui.Panel>
  }
}
`;
  expect(formatDocument(source)).toBe(expected);
  expect(formatDocument(expected)).toBe(expected);
});

test('formatting preserves separators and lays out logical operands, conditional branches and callback heads', () => {
  const source = `action label(ready: Boolean) {
let values=[{a:1;b:2}]
let result=true and(false or true)
let other=false or(true and false)
let message=if ready { "Choose a repository with public releases before you continue." } else { "The selected repository has no releases in the requested channel." }
let hint=if ready {
"Ready"
} else { "Choose repository" }
send(message,on_done:(value)=>{
let next=value+1
next
})
}`;
  const expected = `action label(ready: Boolean) {
  let values = [{ a: 1; b: 2 }]
  let result = true and (false or true)
  let other = false or (true and false)
  let message = if ready {
    "Choose a repository with public releases before you continue."
  } else {
    "The selected repository has no releases in the requested channel."
  }
  let hint = if ready {
    "Ready"
  } else { "Choose repository" }
  send(message, on_done: (value) => {
    let next = value + 1
    next
  })
}
`;
  expect(formatDocument(source)).toBe(expected);
  expect(formatDocument(expected)).toBe(expected);
});

test('formatting keeps mixed markup text boundaries and remains idempotent', () => {
  const source = 'let ui = @import("core.ui")\nscene Greeting { view { <ui.Text>Hello {empty} world</ui.Text> } }';
  const formatted = formatDocument(source);
  expect(formatted).toContain('<ui.Text>Hello {empty} world</ui.Text>');
  expect(formatDocument(formatted)).toBe(formatted);
});

test.each([
  ['two spaces', { useTabs: false, tabWidth: 2 }, '  '],
  ['four spaces', { useTabs: false, tabWidth: 4 }, '    '],
  ['tabs at width two', { useTabs: true, tabWidth: 2 }, '\t'],
  ['tabs at width four', { useTabs: true, tabWidth: 4 }, '\t'],
] as const)('formatting uses %s for nested syntax and preserves literal/comment tabs', (_name, settings, unit) => {
  const options: FormatOptions = Object.freeze(settings);
  const source = `let ui=@import("core.ui")
scene Example {
state label:Text="Left\tRight"
action update() {
if label!="" {
label="Next\tvalue" // Keep\tthis.
}
}
view {
<ui.Panel>
<ui.Text value="{label}"/>
</ui.Panel>
}
}`;
  const expected = `let ui = @import("core.ui")

scene Example {
${unit}state label: Text = "Left\tRight"

${unit}action update() {
${unit.repeat(2)}if label != "" {
${unit.repeat(3)}label = "Next\tvalue" // Keep\tthis.
${unit.repeat(2)}}
${unit}}

${unit}view {
${unit.repeat(2)}<ui.Panel>
${unit.repeat(3)}<ui.Text value="{label}" />
${unit.repeat(2)}</ui.Panel>
${unit}}
}
`;
  expect(formatDocument(source, undefined, options)).toBe(expected);
  expect(formatDocument(expected, undefined, options)).toBe(expected);
});

test.each([
  ['<ui.Text value={title}/>', '    <ui.Text value={title} />'],
  ['<ui.Text value={title}/>\n<ui.Text value="Done"/>', '    <ui.Text value={title} />\n    <ui.Text value="Done" />'],
  ['<><ui.Text value={title}/><ui.Text value="Done"/></>', '    <>\n      <ui.Text value={title} />\n      <ui.Text value="Done" />\n    </>'],
])('formatting optionally separates view code from root markup: %s', (markup, expectedMarkup) => {
  const source = `let ui=@import("core.ui")
scene Example {
view {
let title="Ready" // Keep calculation.
// Show the result.
${markup}
}
}`;
  const expected = `let ui = @import("core.ui")

scene Example {
  view {
    let title = "Ready" // Keep calculation.

    // Show the result.
${expectedMarkup}
  }
}
`;
  const options = { blankLineBeforeMarkup: true };
  expect(formatDocument(source)).toBe(expected.replace('calculation.\n\n', 'calculation.\n'));
  expect(formatDocument(source, undefined, options)).toBe(expected);
  expect(formatDocument(expected, undefined, options)).toBe(expected);
  expect(formatDocument(expected, undefined, { blankLineBeforeMarkup: false })).toBe(expected);
});

test('formatting reports invalid options clearly', () => {
  for (const tabWidth of [0, -1, 1.5, Infinity, NaN]) {
    expect(() => formatDocument('let value = 1', undefined, { tabWidth })).toThrow('tabWidth must be a positive integer.');
  }
  expect(() => formatDocument('let value = 1', undefined, { blankLineBeforeMarkup: 'yes' } as unknown as FormatOptions))
    .toThrow('blankLineBeforeMarkup must be a boolean.');
});

test('formatting quotes only supported escapes and preserves raw control values', () => {
  const source = 'let text = "\u0001\\t\\n\\\\{{raw}}"';
  const formatted = formatDocument(source);
  expect(parseScript(formatted).body.steps).toMatchObject([{ kind: 'bind', value: { kind: 'literal', value: '\u0001\t\n\\{raw}' } }]);
  expect(formatDocument(formatted)).toBe(formatted);
});

test('comment indentation preserves multiline string whitespace and its actual line endings', () => {
  const value = ['first  \\', '  second  \\', 'third'].join('\n');
  const source = `// Keep this  \r\nlet text = "${value}"\r\ntext\r\n`;
  const formatted = formatDocument(source);
  expect(formatted).toContain('// Keep this  \r\n');
  expect(parseScript(formatted).body.steps[0]).toMatchObject({ kind: 'bind', value: { kind: 'literal', value } });
  expect(formatDocument(formatted)).toBe(formatted);
});

test('recovering imported components and lexical type names follow the queried file', () => {
  const files = {
    'main.ana': 'let cards = @import("./cards.ana")\nscene Example { view { <cards.Card ',
    'cards.ana': 'let ui = @import("core.ui")\nexport module Cards { component Card(title: Text) { <ui.Text value={title} /> }\n action helper(title: Text) { title.',
  };
  const project = new SemanticProject({ entry: 'main.ana', files });
  expect(project.document('main.ana').completionAt(files['main.ana'].length).map((item) => item.label)).toContain('title');
  expect(project.document('cards.ana').completionAt(files['cards.ana'].length).map((item) => item.label)).toContain('lower');
  const typed = 'let { DocumentSnapshot: Snapshot } = @import("core.types")\naction view(value: ';
  const labels = analyzeDocument(typed).completionAt(typed.length).map((item) => item.label);
  expect(labels).toContain('Snapshot');
  expect(labels).toContain('Number');
  const connection = 'let { Connection } = @import("core.types")\naction identify(value: Connection): Connection { value }';
  expect(analyzeScript(connection).diagnostics).toEqual([]);
});

test('rename preserves shorthand identities and paired component tags', () => {
  const source = 'let { count } = @import("./counts.ana")\ncount';
  const library = 'export module Counts { let count = 1 }';
  const project = new SemanticProject({ entry: 'main.ana', files: { 'main.ana': source, 'counts.ana': library } });
  expect(project.rename('main.ana', source.lastIndexOf('count'), 'total').some((edit) => edit.text === 'count: total')).toBe(true);
  expect(project.rename('counts.ana', library.indexOf('count'), 'total').some((edit) => edit.text === 'total: count')).toBe(true);
  const markup = 'component Card() { <>text</> }\nscene Example { view { <Card></Card> } }';
  const scene = new SemanticProject({ entry: 'main.ana', files: { 'main.ana': markup } });
  expect(scene.rename('main.ana', markup.indexOf('Card'), 'Tile')).toHaveLength(3);
});
