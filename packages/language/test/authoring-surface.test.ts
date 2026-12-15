import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'bun:test';
import { SemanticProject, type ScriptCompletion, type ScriptDocument, type ScriptHover } from '../src';

// Catalogue-wide editor coverage. Enumeration and expectations come from the generated
// reference contract (packages/spec/reference/*.md), not from the service's own metadata,
// so new catalogue entries are covered automatically and contract drift surfaces here.
// Each family collects every deviation and asserts the list is empty, so one run reports
// all gaps. Queries marked "partial" are editor-state probes over intentionally incomplete
// source; everything else uses fixtures asserted to have no diagnostics.

const reference = (name: string) => readFileSync(new URL(`../../spec/reference/${name}.md`, import.meta.url), 'utf8');

// ---------- contract parsing ----------

interface Section {
  heading: string;
  body: string;
}

function sections(markdown: string, level: '## ' | '### ' = '## '): Section[] {
  const parts = markdown.split(new RegExp(`^${level}`, 'm')).slice(1);
  return parts.map((part) => {
    const newline = part.indexOf('\n');
    return { heading: part.slice(0, newline).trim(), body: part.slice(newline + 1) };
  });
}

function codeSignatures(body: string): string[] {
  return [...body.matchAll(/^```text\n([^\n]+)\n```/gm)].map((match) => match[1]!);
}

function proseAfter(body: string, signature: string): string {
  const after = body.slice(body.indexOf(signature) + signature.length).replace(/^\n```\n+/, '');
  return after.split('\n\n')[0]!.trim();
}

function table(body: string, header: string): string[][] {
  const start = body.indexOf(`| ${header} |`);
  if (start < 0) return [];
  const rows: string[][] = [];
  for (const line of body.slice(start).split('\n').slice(2)) {
    if (!line.startsWith('|')) break;
    // Placeholder rows such as `| — | No ordinary properties | — |` are not entries.
    if (!/^\| `[\w$]+` \|/.test(line)) continue;
    rows.push(line.slice(2, -2).split(/ (?<!\\)\| /).map((cell) => cell.replace(/^`|`$/g, '').replace(/\\\|/g, '|').trim()));
  }
  return rows;
}

/** Split `prefix.name(params): Return` at the top-level `): `. */
function splitSignature(text: string): { name: string; params: string; returns: string } {
  const open = text.indexOf('(');
  const close = text.lastIndexOf('): ');
  return { name: text.slice(0, open).split('.').at(-1)!, params: text.slice(open + 1, close), returns: text.slice(close + 3) };
}

function paramNames(params: string): string[] {
  const names: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of params) {
    if ('(<{['.includes(char)) depth += 1;
    if (')>}]'.includes(char)) depth -= 1;
    if (char === ',' && depth === 0) {
      names.push(current);
      current = '';
    } else current += char;
  }
  if (current.trim()) names.push(current);
  return names.map((param) => param.split(':')[0]!.replace('?', '').trim()).filter(Boolean);
}

/** Canonical type text: `Optional<X>` ≡ `(X)?`, and parentheses around a bare name are dropped. */
function normalType(text: string): string {
  let result = text.replace(/\s+/g, ' ').trim();
  for (let previous = ''; previous !== result; ) {
    previous = result;
    result = result.replace(/Optional<([^<>]*)>/g, '($1)?');
  }
  return result.replace(/\(([\w.<>]+)\)/g, '$1');
}

const genericPattern = /\b[TU]\b/;

/** `Any` in a documented type is a dynamic slot: the service may show the inferred type there. */
function matchesDocumented(shown: string, documented: string): boolean {
  const pattern = normalType(documented).split(/\bAny\b/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.+');
  return new RegExp(`^${pattern}$`).test(normalType(shown));
}

/** Field names of a documented structural record type such as `({ code: Text, message: Text })?`. */
const recordFields = (documented: string) => (documented.includes('{') ? [...documented.matchAll(/(\w+):/g)].map((match) => match[1]!) : []);

// ---------- editor harness ----------

const documents = new Map<string, { document: ScriptDocument; diagnostics: string[] }>();
function open(source: string) {
  let entry = documents.get(source);
  if (!entry) {
    const project = new SemanticProject({ entry: 'main.ana', files: { 'main.ana': source } });
    entry = { document: project.document('main.ana'), diagnostics: project.diagnostics.map((item) => item.message) };
    documents.set(source, entry);
  }
  return entry;
}

const hoverText = (hover: ScriptHover | undefined) => (hover?.contents ?? []).join('\n');
/** First fenced line of a hover, e.g. `round(value: Number) → Number`. */
const hoverHead = (hover: ScriptHover | undefined) => /```ananascript\n([^\n]*)/.exec(hover?.contents[0] ?? '')?.[1] ?? '';

/** Hover at the first character and one character inside `name` (which starts at `at`). */
function hoverBoth(document: ScriptDocument, at: number, name: string) {
  return { start: document.hoverAt(at), inside: name.length > 1 ? document.hoverAt(at + 1) : document.hoverAt(at) };
}

function completion(source: string, offset: number, label: string): ScriptCompletion | undefined {
  return open(source).document.completionAt(offset).find((item) => item.label === label);
}

/** Source after accepting `item`, with snippet placeholders removed. */
function accept(source: string, item: ScriptCompletion): string {
  const text = item.insertTextFormat === 'snippet' ? item.insertText.replace(/\$\{\d+(?::([^}]*))?\}|\$\d+/g, '$1') : item.insertText;
  return source.slice(0, item.range.from) + text + source.slice(item.range.to);
}

/** Problem text when accepting `item` at `start` does not produce exactly `token` followed by `next`. */
function editProblem(source: string, item: ScriptCompletion, start: number, token: string, next: RegExp): string | undefined {
  const edited = accept(source, item).slice(start);
  return edited.startsWith(token) && next.test(edited.slice(token.length)) ? undefined : `edit yields "${edited.slice(0, token.length + 12)}"`;
}

function requireHover(failures: string[], id: string, hovers: ReturnType<typeof hoverBoth>, check: (hover: ScriptHover) => string | undefined) {
  for (const [where, hover] of Object.entries(hovers)) {
    if (!hover) failures.push(`${id}: no hover at ${where}`);
    else {
      const problem = check(hover);
      if (problem) failures.push(`${id}: hover at ${where} ${problem}`);
    }
  }
}

// ---------- built-in modules (modules.md) ----------

interface ModuleEntry {
  path: string;
  root: string;
  member: string[];
  kind: 'namespace' | 'callable' | 'value' | 'type';
  body: string;
}

const modulesMarkdown = reference('modules');
const moduleEntries: ModuleEntry[] = sections(modulesMarkdown.slice(0, modulesMarkdown.indexOf('## Interpreter-only')))
  .filter((section) => /^(std|core)(\.|$)/.test(section.heading))
  .filter((section) => !section.body.includes('Scene tag `'))
  .map(({ heading, body }) => {
    const [root, ...member] = heading.split('.');
    const kind = body.includes('Namespace. Members:')
      ? 'namespace'
      : body.includes('Canonical target:')
        ? 'callable'
        : body.includes('Context value:')
          ? 'value'
          : 'type';
    return { path: heading, root: root!, member, kind, body };
  });

const sceneContextValues = new Set(['core.context.env', 'core.context.preferences']);

/** A diagnostic-free fixture that references the entry; returns the source and the offset of its leaf name. */
function moduleFixture(entry: ModuleEntry): { source: string; at: number } {
  const access = ['M', ...entry.member].join('.');
  const source = sceneContextValues.has(entry.path)
    ? `let ui = @import("core.ui")\nlet M = @import("${entry.root}")\nscene S {\n  action go() { ${access} }\n  view { <ui.Panel title="x" /> }\n}\n`
    : `let M = @import("${entry.root}")\nlet v = ${access}\n`;
  return { source, at: source.indexOf(access) + access.length - entry.member.at(-1)!.length };
}

function memberCompletion(entry: ModuleEntry): ScriptCompletion | undefined {
  const source = `let M = @import("${entry.root}")\n${['M', ...entry.member.slice(0, -1)].join('.')}.`;
  return completion(source, source.length, entry.member.at(-1)!);
}

describe('built-in module surface (reference: modules.md)', () => {
  const families = (kind: ModuleEntry['kind']) => moduleEntries.filter((entry) => entry.kind === kind && entry.member.length > 0);

  test('reference parsing yields every family', () => {
    // Guards against a parser regression silently emptying a family below.
    for (const kind of ['namespace', 'callable', 'type', 'value'] as const) expect(moduleEntries.some((entry) => entry.kind === kind)).toBe(true);
  });

  test('every namespace offers exactly its documented members after `M.<namespace>.`', () => {
    const failures: string[] = [];
    for (const entry of moduleEntries.filter((item) => item.kind === 'namespace')) {
      const documented = [.../Namespace\. Members: (.*)\./.exec(entry.body)![1]!.matchAll(/`([^`]+)`/g)].map((match) => match[1]!);
      const source = `let M = @import("${entry.root}")\n${['M', ...entry.member].join('.')}.`;
      const offered = new Set(open(source).document.completionAt(source.length).map((item) => item.label));
      const missing = documented.filter((name) => !offered.has(name));
      if (missing.length) failures.push(`${entry.path}: missing ${missing.join(', ')}`);
      if (entry.member.length) {
        const own = memberCompletion(entry);
        if (own?.kind !== 'module') failures.push(`${entry.path}: completion kind ${own?.kind ?? 'absent'}, expected module`);
      }
    }
    expect(failures).toEqual([]);
  });

  test('every callable: hover (first char + inside), completion and signature help follow the documented overloads', () => {
    const failures: string[] = [];
    for (const entry of families('callable')) {
      const { source, at } = moduleFixture(entry);
      const { document, diagnostics } = open(source);
      if (diagnostics.length) failures.push(`${entry.path}: fixture diagnostics ${diagnostics.join(' / ')}`);
      const overloads = codeSignatures(entry.body).map(splitSignature);
      const expectedHeads = overloads.map((sig) => normalType(`${sig.name}(${sig.params}) → ${sig.returns}`));
      const summary = proseAfter(entry.body, codeSignatures(entry.body)[0]!);
      const leaf = entry.member.at(-1)!;
      requireHover(failures, entry.path, hoverBoth(document, at, leaf), (hover) => {
        const text = normalType(hoverText(hover));
        const absent = expectedHeads.filter((head) => !text.includes(head));
        if (absent.length) return `lacks signature(s) ${absent.join(' ; ')}`;
        return text.includes(normalType(summary)) ? undefined : 'lacks documented summary';
      });
      const item = memberCompletion(entry);
      const memberSource = `let M = @import("${entry.root}")\n${['M', ...entry.member.slice(0, -1)].join('.')}.`;
      const editIssue = item && editProblem(memberSource, item, memberSource.length, leaf, /^(\(|$)/);
      if (editIssue) failures.push(`${entry.path}: completion ${editIssue}`);
      if (item?.kind !== 'function') failures.push(`${entry.path}: completion kind ${item?.kind ?? 'absent'}, expected function`);
      else if (!normalType(item.detail).includes(expectedHeads[0]!)) failures.push(`${entry.path}: completion detail ${item.detail}`);
      else if (!item.documentation?.includes(summary)) failures.push(`${entry.path}: completion lacks documented summary`);
      // Partial: an open call is the editor state in which signature help is requested.
      const call = `let M = @import("${entry.root}")\n${['M', ...entry.member].join('.')}(`;
      const help = open(`${call})\n`).document.signatureHelpAt(call.length);
      const labels = (help?.signatures ?? []).map((signature) => normalType(signature.label));
      const missingLabels = expectedHeads.filter((head) => !labels.includes(head));
      if (missingLabels.length) failures.push(`${entry.path}: signature help lacks ${missingLabels.join(' ; ')} (got ${labels.join(' ; ') || 'none'})`);
      const first = help?.signatures.find((signature) => normalType(signature.label) === expectedHeads[0]);
      if (first && first.parameters.map((p) => paramNames(p.label)[0]).join(',') !== paramNames(overloads[0]!.params).join(','))
        failures.push(`${entry.path}: signature parameters ${first.parameters.map((p) => p.label).join(', ')}`);
    }
    expect(failures).toEqual([]);
  });

  test('every exported type: hover shows its declared shape, completion is a type', () => {
    const failures: string[] = [];
    for (const entry of families('type')) {
      const { source, at } = moduleFixture(entry);
      const { document, diagnostics } = open(source);
      if (diagnostics.length) failures.push(`${entry.path}: fixture diagnostics ${diagnostics.join(' / ')}`);
      const name = entry.member.at(-1)!;
      const fields = table(entry.body, 'Field').map(([field]) => field!);
      requireHover(failures, entry.path, hoverBoth(document, at, name), (hover) => {
        const head = hoverHead(hover);
        if (!head.includes(name)) return `does not name ${name}: ${head}`;
        const absent = fields.filter((field) => !hoverText(hover).includes(`${field}:`));
        return absent.length ? `lacks field(s) ${absent.join(', ')}` : undefined;
      });
      const item = memberCompletion(entry);
      if (item?.kind !== 'type') failures.push(`${entry.path}: completion kind ${item?.kind ?? 'absent'}, expected type`);
    }
    expect(failures).toEqual([]);
  });

  test('every context value: hover shows name, documented type and canonical path', () => {
    const failures: string[] = [];
    for (const entry of families('value')) {
      const { source, at } = moduleFixture(entry);
      const { document, diagnostics } = open(source);
      if (diagnostics.length) failures.push(`${entry.path}: fixture diagnostics ${diagnostics.join(' / ')}`);
      const documented = /Context value: `(.*)`\. Runtime source/.exec(entry.body)![1]!;
      const name = entry.member.at(-1)!;
      requireHover(failures, entry.path, hoverBoth(document, at, name), (hover) => {
        const head = hoverHead(hover);
        if (!head.startsWith(`${name}: `)) return `head ${head}`;
        // Structural record types are shown through their named alias (observed: env → SceneEnv).
        if (/^\w+$/.test(documented) && normalType(head.slice(name.length + 2)) !== documented) return `type ${head}, expected ${documented}`;
        return hoverText(hover).includes(`\`${entry.path}\``) ? undefined : 'lacks canonical path';
      });
      if (!memberCompletion(entry)) failures.push(`${entry.path}: not offered after parent prefix`);
    }
    expect(failures).toEqual([]);
  });
});

// ---------- scene catalogue (scenes.md) ----------

interface TagContract {
  tag: string;
  summary: string;
  props: { name: string; type: string; required: boolean }[];
  bindings: { name: string; type: string }[];
  events: { name: string; type: string }[];
}

const tagName = /^[A-Z]\w*(\.[A-Z]\w*)*$/;
const tags: TagContract[] = sections(reference('scenes')).filter(({ heading }) => tagName.test(heading)).map(({ heading, body }) => ({
  tag: heading,
  summary: body.trim().split('\n')[0]!.trim(),
  props: table(body, 'Property').map(([name, type, required]) => ({ name: name!, type: type!, required: required === 'Yes' })),
  bindings: table(body, 'Binding').map(([name, type]) => ({ name: name!, type: type! })),
  events: table(body, 'Event').map(([name, type]) => ({ name: name!, type: type! })),
}));

// Partial: tags are placed as children of a Panel without satisfying nesting/required-prop rules,
// because the queries concern editor state at the tag or attribute, not scene validity.
const sceneHead = 'let ui = @import("core.ui")\nscene S {\n  state v: Text = ""\n  action go() {}\n  view { <ui.Panel title="x">';
const sceneTail = '</ui.Panel> }\n}\n';

describe('scene catalogue surface (reference: scenes.md)', () => {
  test('reference parsing yields tags with props, bindings and events', () => {
    expect(tags.some((tag) => tag.tag.includes('.'))).toBe(true);
    for (const key of ['props', 'bindings', 'events'] as const) expect(tags.some((tag) => tag[key].length > 0)).toBe(true);
  });

  test('every tag is offered after its parent prefix and hovers with its documented summary', () => {
    const failures: string[] = [];
    for (const { tag, summary } of tags) {
      const parts = tag.split('.');
      const prefix = `${sceneHead}<ui.${parts.slice(0, -1).map((part) => `${part}.`).join('')}`;
      if (!completion(`${prefix} ${sceneTail}`, prefix.length, parts.at(-1)!)) failures.push(`${tag}: not offered after <ui.${parts.slice(0, -1).join('.')}${parts.length > 1 ? '.' : ''}`);
      const source = `${sceneHead}<ui.${tag} />${sceneTail}`;
      const at = sceneHead.length + '<ui.'.length + tag.length - parts.at(-1)!.length;
      requireHover(failures, tag, hoverBoth(open(source).document, at, parts.at(-1)!), (hover) => {
        if (hoverHead(hover) !== `<ui.${tag}>`) return `head ${hoverHead(hover)}`;
        const text = hoverText(hover);
        if (!text.includes(summary)) return 'lacks documented summary';
        return text.includes(`\`core.ui.${tag}\``) ? undefined : 'lacks canonical path';
      });
    }
    expect(failures).toEqual([]);
  });

  test('every prop, binding and event: completion in attribute and partial-prefix context, hover with documented type', () => {
    const failures: string[] = [];
    for (const contract of tags) {
      const attributes = [
        ...contract.props.map((prop) => ({ label: prop.name, ...prop, form: 'prop' as const })),
        ...contract.bindings.map((binding) => ({ label: `bind:${binding.name}`, ...binding, required: false, form: 'bind' as const })),
        ...contract.events.map((event) => ({ label: `on:${event.name}`, ...event, required: false, form: 'on' as const })),
      ];
      const element = `${sceneHead}<ui.${contract.tag} `;
      for (const attribute of attributes) {
        const id = `${contract.tag} ${attribute.label}`;
        const expectedDetail = normalType(`${attribute.label}: ${attribute.type}`);
        const directive = attribute.form === 'prop' ? '' : `${attribute.form}:`;
        const partial = attribute.label.slice(0, directive.length + Math.ceil(attribute.name.length / 2));
        for (const typed of new Set(['', directive, partial])) {
          const typedSource = `${element}${typed} />${sceneTail}`;
          const item = completion(typedSource, element.length + typed.length, attribute.label);
          const editIssue = item && editProblem(typedSource, item, element.length, `${attribute.label}=`, /^[{"]/);
          if (!item) failures.push(`${id}: not offered after "${typed}"`);
          else if (editIssue) failures.push(`${id}: after "${typed}" ${editIssue}`);
          else if (normalType(item.detail) !== expectedDetail) failures.push(`${id}: completion detail ${item.detail}, expected ${expectedDetail}`);
        }
        const value = attribute.form === 'on' ? '{go}' : '{v}';
        const source = `${element}${attribute.label}=${value} />${sceneTail}`;
        requireHover(failures, id, hoverBoth(open(source).document, element.length + directive.length, attribute.name), (hover) => {
          if (normalType(hoverHead(hover)) !== expectedDetail) return `head ${hoverHead(hover)}, expected ${expectedDetail}`;
          // Role and owner may appear in any hover section; descriptive sections can precede them.
          const expectedRole = { prop: attribute.required ? 'Required property' : 'Optional property', bind: 'Binding', on: 'Event' }[attribute.form];
          const marker = `${expectedRole} of \`<ui.${contract.tag}>\``;
          return hover.contents.some((section) => section.includes(marker)) ? undefined : `lacks "${marker}" in ${JSON.stringify(hover.contents.slice(1))}`;
        });
      }
    }
    expect(failures).toEqual([]);
  });
});

// ---------- receivers (receivers.md) ----------

interface ReceiverEntry {
  section: string;
  name: string;
  method: boolean;
  type: string;
  params: string;
  summary: string;
}

const receivers: ReceiverEntry[] = sections(reference('receivers')).flatMap(({ heading, body }) => [
  ...codeSignatures(body)
    .filter((line) => line.startsWith('receiver.'))
    .map((line) => {
      const signature = splitSignature(line);
      return { section: heading, name: signature.name, method: true, type: signature.returns, params: signature.params, summary: proseAfter(body, line) };
    }),
  ...table(body, 'Property').map(([name, type]) => ({ section: heading, name: name!, method: false, type: type!, params: '', summary: '' })),
]);

/** Valid fixture binding `r` to a value of the section's receiver type, with a slot for one use. */
function receiverFixture(section: string, use: string): string {
  if (section === 'Load<T>')
    return `let ui = @import("core.ui")\nscene S {\n  load r: Number = 1\n  action go() { ${use} }\n  view { <ui.Panel title="x" /> }\n}\n`;
  if (section.startsWith('Text replacement')) return `let r = "a"\n${use}\n`;
  if (section === 'List<T>') return `let r = [1, 2]\n${use}\n`;
  if (section === 'Web') return `let { web } = @import("std.net")\nlet r = web\n${use}\n`;
  if (['Text', 'Number', 'Money', 'Date', 'URL', 'Document'].includes(section)) return `action probe(r: ${section}) {\n  ${use}\n}\n`;
  return `let { ${section} } = @import("core.types")\naction probe(r: ${section}) {\n  ${use}\n}\n`;
}

describe('receiver surface (reference: receivers.md)', () => {
  test('reference parsing yields receiver methods and properties', () => {
    expect(receivers.some((entry) => entry.method)).toBe(true);
    expect(receivers.some((entry) => !entry.method)).toBe(true);
  });

  test('every receiver method and property: completion, hover (first char + inside) and signature help', () => {
    const failures: string[] = [];
    for (const entry of receivers) {
      const id = `${entry.section}.${entry.name}`;
      const use = `r.${entry.name}${entry.method ? '()' : ''}`;
      const source = receiverFixture(entry.section, use);
      const at = source.indexOf(use) + 2;
      const { document, diagnostics } = open(source);
      // Methods with required parameters are probed as partial calls: the only accepted
      // diagnostics are the documented "Supply <param>." prompts for those parameters.
      const required = paramNames(entry.params.split(', ').filter((param) => !/^\w+\?/.test(param.trim())).join(', '));
      const unexpected = diagnostics.filter((message) => !required.some((param) => message === `Supply ${param}.`));
      if (unexpected.length) failures.push(`${id}: fixture diagnostics ${unexpected.join(' / ')}`);

      const generic = genericPattern.test(entry.params) || genericPattern.test(entry.type);
      // A name documented as both method and property (e.g. Number.round) is one usable member;
      // hover and completion may present either documented form.
      const forms = receivers.filter((other) => other.section === entry.section && other.name === entry.name);
      const heads = forms.map((form) => (form.method ? `${form.name}(${form.params}) → ${form.type}` : `${form.name}: ${form.type}`));
      const fields = entry.method ? [] : recordFields(entry.type);
      requireHover(failures, id, hoverBoth(document, at, entry.name), (hover) => {
        const shown = normalType(hoverHead(hover));
        if (!forms.some((form) => shown.startsWith(form.method ? `${form.name}(` : `${form.name}: `))) return `head ${shown}`;
        // Structural records may display through a named type; their fields are checked by completion below.
        if (!generic && !fields.length && !heads.some((head) => matchesDocumented(shown, head))) return `head ${shown}, expected ${heads.map(normalType).join(' or ')}`;
        const summaries = forms.map((form) => form.summary).filter(Boolean);
        return summaries.length && !summaries.some((summary) => hoverText(hover).includes(summary)) ? 'lacks documented summary' : undefined;
      });
      if (fields.length) {
        const memberSource = receiverFixture(entry.section, `r.${entry.name}.`);
        const memberAt = memberSource.indexOf(`r.${entry.name}.`) + entry.name.length + 3;
        const offered = new Set(open(memberSource).document.completionAt(memberAt).map((item) => item.label));
        const missing = fields.filter((field) => !offered.has(field));
        if (missing.length) failures.push(`${id}: documented record field(s) ${missing.join(', ')} not offered after "r.${entry.name}."`);
      }

      const prefixSource = source.slice(0, at) + source.slice(at + use.length - 2);
      const item = completion(prefixSource, at, entry.name);
      const editIssue = item && editProblem(prefixSource, item, at, entry.name, /^(\(|\W|$)/);
      if (!item) failures.push(`${id}: not offered after "r."`);
      else if (editIssue) failures.push(`${id}: completion ${editIssue}`);
      else if (entry.method && forms.length === 1 && item.kind !== 'method') failures.push(`${id}: completion kind ${item.kind}, expected method`);

      if (entry.method) {
        const help = document.signatureHelpAt(at + entry.name.length + 1);
        const names = (help?.signatures[0]?.parameters ?? []).map((param) => paramNames(param.label)[0]);
        if (!help?.signatures.length) failures.push(`${id}: no signature help`);
        else if (names.join(',') !== paramNames(entry.params).join(',')) failures.push(`${id}: signature parameters ${names.join(',')}, expected ${paramNames(entry.params).join(',')}`);
      }
    }
    expect(failures).toEqual([]);
  });
});

// ---------- representative fixed edits ----------

describe('completion edits produce the intended complete token', () => {
  // [description, source with | at the cursor, label, expected source after accepting (snippet placeholders removed)]
  const cases: [string, string, string, string][] = [
    ['event after directive', `${sceneHead}<ui.List on:| />${sceneTail}`, 'on:more', `${sceneHead}<ui.List on:more={} />${sceneTail}`],
    ['event after partial directive name', `${sceneHead}<ui.List on:mo| />${sceneTail}`, 'on:more', `${sceneHead}<ui.List on:more={} />${sceneTail}`],
    ['binding after partial name', `${sceneHead}<ui.List bind:se| />${sceneTail}`, 'bind:search', `${sceneHead}<ui.List bind:search={} />${sceneTail}`],
    ['prop after partial name', `${sceneHead}<ui.List ti| />${sceneTail}`, 'title', `${sceneHead}<ui.List title={} />${sceneTail}`],
    ['nested tag after parent prefix', `${sceneHead}<ui.List.It| ${sceneTail}`, 'Item', `${sceneHead}<ui.List.Item ${sceneTail}`],
    ['type annotation after partial name', 'let x: Te| = ""\n', 'Text', 'let x: Text = ""\n'],
    ['interpolation after partial name', 'let spent = 1\nlet label = "Spent {sp|}"\n', 'spent', 'let spent = 1\nlet label = "Spent {spent}"\n'],
  ];
  test.each(cases)('%s', (_description, marked, label, expected) => {
    const cursor = marked.indexOf('|');
    const source = marked.slice(0, cursor) + marked.slice(cursor + 1);
    const item = completion(source, cursor, label);
    expect(item?.label).toBe(label);
    expect(accept(source, item!)).toBe(expected);
  });
});
