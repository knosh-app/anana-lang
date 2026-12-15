import { expect, test } from 'bun:test';
import { analyzeScript, formatDocument, parseScript, parseScriptForAuthoring } from '../src';

const ui = 'let ui=@import("core.ui")\n';

function formatValid(source: string): string {
  expect(analyzeScript(source).diagnostics).toEqual([]);
  const formatted = formatDocument(source);
  expect(analyzeScript(formatted).diagnostics).toEqual([]);
  expect(formatDocument(formatted)).toBe(formatted);
  return formatted;
}

test.each([
  ['parenthesis', 'let value=(1 // tail\n)'],
  ['call', 'action same(value:Number):Number{value}\nsame(1 // tail\n)'],
  ['parameters', 'action same(value:Number // tail\n):Number{value}\nsame(1)'],
  ['empty parameters and call', 'action no_args(// tail\n):Number{1}\nno_args(// tail\n)'],
  ['import', 'let math=@import(/* module */ "std.math" // tail\n)\nmath.round(1)'],
  ['generic', 'action same(value:List<Number // tail\n>):List<Number>{value}\nsame([1])'],
  ['destructuring', 'let {round, // tail\n}=@import("std.math")\nround(1)'],
  ['attribute', ui + 'scene Demo{view{<ui.Panel title={"A" // tail\n}><ui.Text text="Hello"/></ui.Panel>}}'],
  ['child', ui + 'scene Demo{view{<ui.Panel>{empty // tail\n}</ui.Panel>}}'],
])('line comments retain a real newline before the %s closer', (_name, source) => {
  const formatted = formatValid(source);
  expect(formatted).toContain('// tail\n');
  const spelling = (text: string) => {
    const parsed = parseScriptForAuthoring(text);
    return {
      tokens: parsed.tokens.filter(token => token.kind !== 'eof' && token.kind !== 'markup_text'
        && (token.kind !== 'semi' || text.slice(token.from, token.to) === ';')).map(token => [token.kind, token.text]),
      comments: parsed.comments.map(range => text.slice(range.from, range.to)),
    };
  };
  expect(spelling(formatted)).toEqual(spelling(source));
});

const longType = 'VeryLongTypeName'.repeat(8);
const longBinding = 'longName'.repeat(16);
test.each([
  ['record generic', 'type Rows=List<{title:Text,description:Text,category:Text,status:Text,completed:Boolean,parent:Text?,children:List<Text>}>\nlet rows:Rows=[]', '}>'],
  ['long generic', `type ${longType}=Number\ntype Values=List<${longType}>\nlet value:Values=[1]`, `${longType}>`],
  ['import bindings', 'let {Panel,Stack,Text,Markdown,Metric,Progress,Actions,Action,Detail,Form,DocumentPicker,TextField,TextArea,DateField,MoneyField,NumberField,Option,Grid,List}=@import("core.ui")', 'List } = @import'],
  ['long binding', `module Values{let ${longBinding}=1}\nlet {${longBinding}}=Values`, `${longBinding} } = Values`],
])('wide %s uses lexer-safe closing boundaries', (_name, source, closing) => {
  const formatted = formatValid(source);
  expect(formatted).toContain(closing);
  expect(formatted.split('\n').length).toBeGreaterThan(source.split('\n').length);
});

test('loop pairs and modifier lists have their own header spacing', () => {
  const longName = 'long'.repeat(20);
  const source = ui + `scene Demo {
load first=[1] with debounce(1.seconds),cache(2.seconds)
load ${longName}=1 with debounce(1.seconds),cache(2.seconds)
action loop(){for item,index in [1,2]{let unused=item+index;unused}}
view{<ui.Panel/>}
}`;
  const formatted = formatValid(source);
  expect(formatted).toContain('load first = [1] with debounce(1.seconds), cache(2.seconds)');
  expect(formatted).toContain('with debounce(1.seconds),\n    cache(2.seconds)');
  expect(formatted).toContain('for item, index in [1, 2] {');
});

function markupTexts(value: unknown): string[] {
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.flatMap(markupTexts);
  const node = value as Record<string, unknown>;
  if (node.kind === 'markup_text') return [String(node.text)];
  return Object.values(node).flatMap(markupTexts);
}

test('multiline tag text reindents only discarded whitespace and retains decoded values', () => {
  const quoted = ['"first  \\', '  second"'].join('\n');
  const source = ui + `let quoted=${quoted}
scene Demo{view{<ui.Panel><ui.Text>
  Hello {{name}}!
  Unicode café 🍍 é and spaces.
</ui.Text><ui.Markdown>## Title\n\n- {{raw}}\n- \\escape</ui.Markdown></ui.Panel>}}`;
  const values = ['Hello {name}! Unicode café 🍍 é and spaces.', '## Title - {raw} - \\escape'];
  expect(markupTexts(parseScript(source).declarations)).toEqual(values);
  const formatted = formatValid(source);
  expect(markupTexts(parseScript(formatted).declarations)).toEqual(values);
  expect(formatted).toContain(`let quoted = ${quoted}`);
  expect(formatted).toContain('      <ui.Text>\n        Hello {{name}}!\n        Unicode café 🍍 é and spaces.\n      </ui.Text>');
  expect(formatted).toContain('      <ui.Markdown>\n        ## Title\n\n        - {{raw}}\n        - \\escape\n      </ui.Markdown>');
});

test.each([
  ['Hello {empty} world', ['Hello ', ' world']],
  ['  Hello\nworld', ['  Hello world']],
  ['Hello\nworld  ', ['Hello world  ']],
])('meaningful inline/mixed text stays authored: %s', (text, values) => {
  const formatted = formatValid(ui + `scene Demo{view{<ui.Panel><ui.Text>${text}</ui.Text></ui.Panel>}}`);
  expect(formatted).toContain(`<ui.Text>${text}</ui.Text>`);
  expect(markupTexts(parseScript(formatted).declarations)).toEqual(values);
});

test('contextual operators are spaced while member and index shorthand stay tight', () => {
  const formatted = formatValid('let numbers=[1,2,3].map(.*2).filter(.>0).map(.+1)\nlet fields=[{value:1}].map(.value)\nlet computed=[{value:1}].map(.["value"])');
  expect(formatted).toContain('.map(. * 2).filter(. > 0).map(. + 1)');
  expect(formatted).toContain('.map(.value)');
  expect(formatted).toContain('.map(.["value"])');
});
