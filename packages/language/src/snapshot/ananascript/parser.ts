import { referenceAt } from '../formulas-references';
import type { FormulaReference } from '../formulas-types';
import { formulaLimits } from '../formulas-types';
import { assertFormulaKey } from '../formulas-values';
import { diagnostic, ScriptError } from './errors';
import { normalizeScriptSource, resolveScriptImport } from './source-set';
import { getBuiltinModule } from './modules';
import { programExpressions, walkExpression } from './ast';
import {
  languageVersion,
  type Argument,
  type Block,
  type ComponentDeclaration,
  type ComponentParameter,
  type Declaration,
  type Diagnostic,
  type ElementExpression,
  type Expression,
  type MarkupAttribute,
  type ModuleDeclaration,
  type Parameter,
  type SceneDeclaration,
  type SceneHook,
  type SceneItem,
  type SceneModifier,
  type ScriptProgram,
  type ScriptSourceInput,
  type ScriptType,
  type SourceRange,
  type Step,
} from './types';

export interface ScriptToken {
  kind:
    | 'ident'
    | 'number'
    | 'string'
    | 'time'
    | 'symbol'
    | 'semi'
    | 'reference'
    | 'eof'
    | 'markup_open'
    | 'markup_close'
    | 'markup_end'
    | 'markup_text'
    | 'markup_error';
  text: string;
  from: number;
  to: number;
  value?: string;
  /** This string or a nested string has an unclosed quote. Retained for editor recovery. */
  unterminated?: boolean;
  reference?: FormulaReference;
}
type Token = ScriptToken;

export interface KeywordContext extends SourceRange {
  word: string;
}

export interface Interpolation extends SourceRange {
  expression: Expression;
  tokens: ScriptToken[];
  comments: SourceRange[];
  typeRanges: SourceRange[];
  keywordContexts: KeywordContext[];
  /** Editor recovery only; the compiler still treats an invalid interpolation as literal text. */
  recovered?: boolean;
}

/** Current grammar words. Retired spellings accepted only for diagnostics are excluded. */
export const scriptKeywords: readonly string[] = [
  'type',
  'action',
  'automation',
  'on',
  'where',
  'let',
  'if',
  'else',
  'for',
  'in',
  'repeat',
  'try',
  'catch',
  'retry',
  'wait',
  'until',
  'all',
  'any',
  'up',
  'to',
  'async',
  'fail',
  'return',
  'stop',
  'skip',
  'break',
  'with',
  'activation',
  'and',
  'or',
  'not',
  'is',
  'set',
  'true',
  'false',
  'empty',
  'scene',
  'component',
  'state',
  'load',
  'view',
  'bind',
  'accepts',
  'children',
  'export',
  'module',
  'import',
];

const nonValue = new Set([
  'type',
  'action',
  'automation',
  'on',
  'where',
  'let',
  'if',
  'else',
  'for',
  'in',
  'repeat',
  'try',
  'catch',
  'retry',
  'wait',
  'async',
  'fail',
  'with',
  'activation',
  'and',
  'or',
  'not',
  'is',
  'thing',
  'then',
  'when',
  'var',
  'null',
]);

function canEnd(token: Token | undefined): boolean {
  if (!token) return false;
  if (token.kind === 'markup_end') return true;
  if (
    token.kind === 'number' ||
    token.kind === 'string' ||
    token.kind === 'time' ||
    token.kind === 'reference'
  )
    return true;
  if (token.kind === 'symbol' && [')', ']', '}'].includes(token.text)) return true;
  if (token.kind === 'ident') return !nonValue.has(token.text);
  return false;
}

function expectsTimeOperand(token: Token | undefined): boolean {
  return !canEnd(token) || (token?.kind === 'ident' && ['return', 'until'].includes(token.text));
}

function continuesLine(token: Token | undefined): boolean {
  if (!token) return false;
  if (token.kind === 'symbol' && ['.', '?.', '??'].includes(token.text)) return true;
  return (
    token.kind === 'ident' &&
    ['and', 'or', 'else', 'catch', 'on', 'where', 'with', 'in'].includes(token.text)
  );
}

function lex(source: string, comments?: SourceRange[]): Token[] {
  const raw: Token[] = [];
  let index = 0;
  const push = (token: Token) => raw.push(token);
  while (index < source.length) {
    const char = source[index]!;
    if (char === ' ' || char === '\t' || char === '\r') {
      index++;
      continue;
    }
    if (char === '\n') {
      push({ kind: 'symbol', text: '\n', from: index, to: index + 1 });
      index++;
      continue;
    }
    if (char === '/' && source[index + 1] === '/') {
      const from = index;
      while (index < source.length && source[index] !== '\n') index++;
      comments?.push({ from, to: index });
      continue;
    }
    if (char === '/' && source[index + 1] === '*') {
      const start = index;
      index += 2;
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/'))
        index++;
      const closed = index < source.length;
      index = Math.min(source.length, index + 2);
      comments?.push({ from: start, to: index });
      if (!closed)
        push({ kind: 'symbol', text: 'unclosed-comment', from: start, to: index });
      continue;
    }
    if (char === '$') {
      const reference = referenceAt(source, index);
      if (reference) {
        push({
          kind: 'reference',
          text: source.slice(index, reference.to),
          from: index,
          to: reference.to,
          reference,
        });
        index = reference.to;
        continue;
      }
    }
    if (char === '"' || char === "'") {
      const token = stringToken(source, index);
      push(token);
      index = token.to;
      continue;
    }
    if (char === '<' && /[A-Za-z_>]/.test(source[index + 1] ?? '')) {
      const previous = raw.at(-1);
      const expectsOperand =
        !canEnd(previous) || previous?.text === 'return' || previous?.text === '\n';
      if (expectsOperand) {
        const scanned = scanMarkup(source, index, comments);
        raw.push(...scanned.tokens);
        index = scanned.to;
        continue;
      }
    }
    const number =
      /^(?:\d(?:_?\d)*|\.\d(?:_?\d)*)(?:\.(?![A-Za-z_])\d(?:_?\d)*)?(?:[eE][+-]?\d+)?/.exec(
        source.slice(index),
      );
    if (number) {
      const spelling = number[0].replace(/_/g, '');
      const previous = raw.at(-1);
      if (
        /^\d{2}$/.test(spelling) &&
        source[index + number[0].length] === ':' &&
        /^\d{2}/.test(source.slice(index + number[0].length + 1, index + number[0].length + 3)) &&
        expectsTimeOperand(previous)
      ) {
        const text = source.slice(index, index + number[0].length + 3);
        push({
          kind: 'time',
          text,
          value: `${text.slice(0, 2)}:${text.slice(3)}`,
          from: index,
          to: index + text.length,
        });
        index += text.length;
        continue;
      }
      push({
        kind: 'number',
        text: number[0],
        value: spelling,
        from: index,
        to: index + number[0].length,
      });
      index += number[0].length;
      continue;
    }
    const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(index));
    if (word) {
      push({ kind: 'ident', text: word[0], from: index, to: index + word[0].length });
      index += word[0].length;
      continue;
    }
    const symbol =
      /^(?:===|!==|==|!=|<=|>=|&&|\|\||\?\?|\?\.|\*\*|=>|->|[+\-*/%^<>()[\]{},.:?!])/.exec(
        source.slice(index),
      );
    if (symbol) {
      push({ kind: 'symbol', text: symbol[0], from: index, to: index + symbol[0].length });
      index += symbol[0].length;
      continue;
    }
    push({ kind: 'symbol', text: char, from: index, to: index + 1 });
    index++;
  }
  push({ kind: 'eof', text: '', from: source.length, to: source.length });
  return insertSemicolons(raw);
}

/** Tag/text modes suppress statement newlines; embedded expressions use the ordinary lexer. */
function scanMarkup(source: string, start: number, comments?: SourceRange[]) {
  const tokens: Token[] = [];
  let index = start;
  let failed = false;
  const emit = (kind: Token['kind'], text: string, from: number, to: number, value?: string) =>
    tokens.push({ kind, text, from, to, ...(value === undefined ? {} : { value }) });
  const error = () => {
    if (!failed) emit('markup_error', 'unclosed-markup', start, index);
    failed = true;
  };
  const embedded = () => {
    const open = index++;
    const end = matchingBrace(source, open);
    if (end >= source.length) {
      index = source.length;
      error();
      return;
    }
    emit('symbol', '{', open, open + 1);
    const nestedComments: SourceRange[] = [];
    const inner = lex(source.slice(index, end), nestedComments);
    tokens.push(
      ...inner.filter((token) => token.kind !== 'eof').map((token) => shift(token, index)),
    );
    comments?.push(
      ...nestedComments.map((range) => ({ from: range.from + index, to: range.to + index })),
    );
    emit('symbol', '}', end, end + 1);
    index = end + 1;
  };
  const element = (depth: number) => {
    if (depth > 64) {
      error();
      index = source.length;
      return;
    }
    const from = index++;
    emit('markup_open', '<', from, index);
    while (index < source.length && !failed) {
      const char = source[index]!;
      if (/\s/.test(char)) {
        index++;
        continue;
      }
      if (source.startsWith('/>', index)) {
        emit('markup_end', '/>', index, index + 2);
        index += 2;
        return;
      }
      if (char === '>') {
        emit('symbol', '>', index, index + 1);
        index++;
        break;
      }
      if (char === '{') {
        embedded();
        continue;
      }
      if (char === '"' || char === "'") {
        const token = stringToken(source, index);
        tokens.push(token);
        index = token.to;
        continue;
      }
      const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(index));
      if (word) {
        emit('ident', word[0], index, index + word[0].length);
        index += word[0].length;
        continue;
      }
      emit('symbol', char, index, index + 1);
      index++;
    }
    while (index < source.length && !failed) {
      if (source.startsWith('</', index)) {
        emit('markup_close', '</', index, index + 2);
        index += 2;
        while (index < source.length && source[index] !== '>') {
          if (/\s/.test(source[index]!)) {
            index++;
            continue;
          }
          const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(index));
          if (word) {
            emit('ident', word[0], index, index + word[0].length);
            index += word[0].length;
          } else {
            emit('symbol', source[index]!, index, index + 1);
            index++;
          }
        }
        if (source[index] !== '>') {
          error();
          return;
        }
        emit('markup_end', '>', index, index + 1);
        index++;
        return;
      }
      if (source[index] === '<') {
        element(depth + 1);
        continue;
      }
      if (source[index] === '{' && source[index + 1] !== '{') {
        embedded();
        continue;
      }
      const textStart = index;
      while (index < source.length && source[index] !== '<') {
        if (source.startsWith('{{', index) || source.startsWith('}}', index)) {
          index += 2;
          continue;
        }
        if (source[index] === '{') break;
        index++;
      }
      emit('markup_text', source.slice(textStart, index), textStart, index);
    }
    if (!failed) error();
  };
  element(0);
  return { tokens, to: index };
}

function stringToken(source: string, start: number): Token {
  const scanned = scanString(source, start);
  return {
    kind: 'string',
    text: source.slice(start, scanned.to),
    value: scanned.raw,
    from: start,
    to: scanned.to,
    ...(scanned.closed ? {} : { unterminated: true }),
  };
}

function scanString(source: string, start: number): { to: number; raw: string; closed: boolean } {
  let index = start + 1;
  const quote = source[start];
  let depth = 0;
  let nestedClosed = true;
  while (index < source.length) {
    const char = source[index]!;
    if (char === '\\') {
      const width = source[index + 1] === '\r' && source[index + 2] === '\n' ? 3 : 2;
      index = Math.min(source.length, index + width);
      continue;
    }
    if (char === quote && depth === 0)
      return { to: index + 1, raw: source.slice(start + 1, index), closed: nestedClosed };
    if ((char === '"' || char === "'") && depth > 0) {
      const nested = scanString(source, index);
      nestedClosed &&= nested.closed;
      index = nested.to;
      continue;
    }
    if (depth > 0 && char === '/' && source[index + 1] === '/') {
      while (index < source.length && source[index] !== '\n') index++;
      continue;
    }
    if (depth > 0 && char === '/' && source[index + 1] === '*') {
      const close = source.indexOf('*/', index + 2);
      index = close < 0 ? source.length : close + 2;
      continue;
    }
    if (char === '{') {
      if (source[index + 1] === '{' && depth === 0) {
        index += 2;
        continue;
      }
      depth++;
      index++;
      continue;
    }
    if (char === '}') {
      if (source[index + 1] === '}' && depth === 0) {
        index += 2;
        continue;
      }
      if (depth > 0) depth--;
      index++;
      continue;
    }
    if ((char === '\n' || char === '\r') && depth === 0) break;
    index++;
  }
  return { to: index, raw: source.slice(start + 1, index), closed: false };
}

function insertSemicolons(tokens: Token[]): Token[] {
  const result: Token[] = [];
  let paren = 0;
  let bracket = 0;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token.kind === 'symbol' && token.text === '\n') {
      if (paren === 0 && bracket === 0) {
        const previous = [...result].reverse().find((item) => item.kind !== 'semi');
        let nextIndex = index + 1;
        while (tokens[nextIndex]?.kind === 'symbol' && tokens[nextIndex]?.text === '\n')
          nextIndex++;
        const next = tokens[nextIndex];
        if (canEnd(previous) && !continuesLine(next))
          result.push({ kind: 'semi', text: ';', from: token.from, to: token.to });
      }
      continue;
    }
    if (token.kind === 'symbol') {
      if (token.text === '(') paren++;
      if (token.text === ')') paren = Math.max(0, paren - 1);
      if (token.text === '[') bracket++;
      if (token.text === ']') bracket = Math.max(0, bracket - 1);
    }
    result.push(token);
  }
  return result;
}

class ParseFailure extends Error {}

class Parser {
  private index = 0;
  private nodes = 0;
  private hasMissingValue = false;
  private moduleDepth = 0;
  /** When set, `Name {` does not consume the brace that belongs to if/for/repeat/where. */
  private blockStop = false;
  readonly diagnostics: Diagnostic[] = [];
  readonly typeRanges: SourceRange[] = [];
  readonly keywordContexts: KeywordContext[] = [];
  readonly triggerRanges: SourceRange[] = [];
  readonly embeddedTokens: ScriptToken[] = [];
  readonly embeddedComments: SourceRange[] = [];
  readonly interpolations: Interpolation[] = [];

  constructor(
    private readonly source: string,
    private readonly tokens: Token[],
    private readonly recover = false,
  ) {}

  parse(): ScriptProgram {
    const declarations: Declaration[] = [];
    const modules: ModuleDeclaration[] = [];
    const steps: Step[] = [];
    while (!this.eof) {
      this.skipSeparators();
      if (this.eof) break;
      const before = this.index;
      if (this.isWord('export') || this.isWord('module')) modules.push(this.moduleDeclaration());
      else if (
        this.isWord('type') ||
        this.isWord('thing') ||
        this.isWord('action') ||
        this.isWord('automation') ||
        this.isWord('scene') ||
        this.isComponentDeclaration()
      )
        declarations.push(this.declaration());
      else steps.push(this.statement(steps.length > 0));
      this.skipSeparators();
      if (this.recover && this.index === before) this.take();
    }
    return {
      kind: 'program',
      version: languageVersion,
      source: this.source,
      from: 0,
      to: this.source.length,
      declarations,
      modules,
      body: { kind: 'block', steps, from: 0, to: this.source.length },
      apiRequests: [],
    };
  }

  private moduleDeclaration(): ModuleDeclaration {
    const start = this.peek;
    this.node();
    if (++this.moduleDepth > 64) {
      this.report('module_depth', 'Modules cannot be nested more than 64 levels.', start);
      throw new ParseFailure();
    }
    const exported = this.acceptWord('export');
    if (!this.acceptWord('module'))
      this.report('module', 'Write export module Name { ... }.', this.peek);
    const name = this.expectIdent('Name this module.');
    this.expectSymbol('{');
    const declarations: Declaration[] = [];
    const modules: ModuleDeclaration[] = [];
    const steps: Step[] = [];
    while (!this.eof && !this.isSymbol('}')) {
      this.skipSeparators();
      if (this.isSymbol('}')) break;
      const before = this.index;
      if (this.isWord('module')) modules.push(this.moduleDeclaration());
      else if (
        ['type', 'action', 'automation', 'scene'].some((word) => this.isWord(word)) ||
        this.isComponentDeclaration()
      )
        declarations.push(this.declaration());
      else {
        if (!this.isWord('let'))
          this.report(
            'module_item',
            'A module contains let, action, type, component, scene, automation, or module declarations.',
            this.peek,
          );
        steps.push(this.statement());
      }
      this.skipSeparators();
      if (this.index === before) this.take();
    }
    const end = this.expectSymbol('}');
    this.moduleDepth--;
    return {
      kind: 'module',
      name: name.text,
      exported,
      declarations,
      modules,
      body: { kind: 'block', steps, from: start.from, to: end.to },
      from: start.from,
      to: end.to,
    };
  }

  private declaration(): Declaration {
    if (this.isWord('type') || this.isWord('thing')) return this.typeDeclaration();
    if (this.isWord('action')) return this.actionDeclaration();
    if (this.isWord('scene')) return this.sceneDeclaration();
    if (this.isComponentDeclaration()) return this.componentDeclaration();
    return this.automationDeclaration();
  }

  private isComponentDeclaration() {
    return (
      this.isWord('component') &&
      this.tokens[this.index + 1]?.kind === 'ident' &&
      this.tokens[this.index + 2]?.text === '('
    );
  }

  private sceneDeclaration(): SceneDeclaration {
    const start = this.take();
    const name = this.expectIdent('Name this scene.');
    let parameters: Parameter[] = [];
    if (this.acceptSymbol('(')) {
      parameters = this.parameters();
      this.expectSymbol(')');
    }
    this.skipSeparators();
    let trigger: SceneDeclaration['trigger'];
    if (this.acceptWord('on')) {
      const from = this.previous.to;
      const source = this.stoppedExpression();
      trigger = { source, from: source.from, to: source.to };
      this.triggerRanges.push({ from, to: source.to });
    }
    this.expectSymbol('{', 'Start the scene with {.');
    const items: SceneItem[] = [];
    while (!this.eof && !this.isSymbol('}')) {
      this.skipSeparators();
      if (this.isSymbol('}')) break;
      const before = this.index;
      if (this.isWord('state')) items.push(this.stateDeclaration());
      else if (this.isWord('load')) items.push(this.loadDeclaration());
      else if (this.isWord('action')) items.push(this.actionDeclaration());
      else if (this.isWord('type')) items.push(this.typeDeclaration());
      else if (this.isWord('on')) items.push(this.sceneHook());
      else if (this.isWord('view')) {
        const token = this.take();
        const body = this.blockAfter('view');
        items.push({ kind: 'view', body, from: token.from, to: body.to });
      } else {
        const message = this.isWord('let')
          ? 'Use state for a mutable scene value, or load for derived data. Put local let values inside view or an action.'
          : 'A scene contains state, load, action, on, type, and exactly one view.';
        const fix = this.isWord('let') ? 'load' : undefined;
        this.report('scene_item', message, this.peek, fix);
        this.statement();
      }
      this.skipSeparators();
      if (this.index === before) this.take();
    }
    const end = this.expectSymbol('}');
    return {
      kind: 'scene',
      name: name.text,
      parameters,
      trigger,
      items,
      from: start.from,
      to: end.to,
    };
  }

  private modifiers(): SceneModifier[] {
    const modifiers: SceneModifier[] = [];
    if (!this.acceptWord('with')) return modifiers;
    do {
      const name = this.expectIdent('Name a modifier, such as persist, debounce, or cache.');
      let args: Argument[] = [];
      if (this.acceptSymbol('(')) {
        args = this.arguments();
        this.expectSymbol(')');
      }
      modifiers.push({ name: name.text, args, from: name.from, to: this.previous.to });
    } while (this.acceptSymbol(','));
    return modifiers;
  }

  private stateDeclaration(): Extract<SceneItem, { kind: 'state' }> {
    const start = this.take();
    const name = this.expectIdent('Name this state slot.');
    this.expectSymbol(':', 'Give state a type: state name: Type = initial.');
    const type = this.typeExpr();
    const initial = this.acceptSymbol('=') ? this.expression() : undefined;
    const modifiers = this.modifiers();
    return {
      kind: 'state',
      name: name.text,
      type,
      initial,
      modifiers,
      from: start.from,
      to: this.previous.to,
    };
  }

  private loadDeclaration(): Extract<SceneItem, { kind: 'load' }> {
    const start = this.take();
    const name = this.expectIdent('Name this load.');
    const type = this.acceptSymbol(':') ? this.typeExpr() : undefined;
    this.expectSymbol('=');
    const value = this.expression();
    const modifiers = this.modifiers();
    return {
      kind: 'load',
      name: name.text,
      type,
      value,
      modifiers,
      from: start.from,
      to: this.previous.to,
    };
  }

  private sceneHook(): SceneHook {
    const start = this.take();
    const phase = this.expectIdent('Choose mount, unmount, show, hide, or every.');
    const phases = ['mount', 'unmount', 'show', 'hide', 'every'];
    if (!phases.includes(phase.text))
      this.report('scene_hook', 'Choose mount, unmount, show, hide, or every.', phase);
    let interval: Expression | undefined;
    if (phase.text === 'every') {
      this.expectSymbol('(');
      interval = this.expression();
      this.expectSymbol(')');
    }
    const body = this.blockAfter('hook');
    return {
      kind: 'hook',
      phase: phase.text as SceneHook['phase'],
      interval,
      body,
      from: start.from,
      to: body.to,
    };
  }

  private componentDeclaration(): ComponentDeclaration {
    const start = this.take();
    const name = this.expectIdent('Name this component.');
    this.expectSymbol('(');
    const parameters: ComponentParameter[] = [];
    while (!this.eof && !this.isSymbol(')')) {
      let mode: ComponentParameter['mode'] = 'value';
      if (this.isWord('bind') || this.isWord('on')) mode = this.take().text as 'bind' | 'on';
      parameters.push({ ...this.parameter(false), mode });
      if (!this.acceptSymbol(',')) break;
    }
    this.expectSymbol(')');
    let acceptsChildren: ScriptType | undefined;
    if (this.acceptWord('accepts')) {
      if (!this.acceptWord('children'))
        this.report('children', 'Write accepts children: List<View<Tag>>.', this.peek);
      this.expectSymbol(':');
      acceptsChildren = this.typeExpr();
    }
    const body = this.blockAfter('component');
    let firstMarkup = body.steps.length;
    while (firstMarkup > 0) {
      const step = body.steps[firstMarkup - 1]!;
      if (step.kind !== 'expression' || step.value.kind !== 'element') break;
      firstMarkup--;
    }
    if (body.steps.length - firstMarkup > 1) {
      const siblings = body.steps.splice(firstMarkup) as Extract<Step, { kind: 'expression' }>[];
      const from = siblings[0]!.from,
        to = siblings.at(-1)!.to;
      body.steps.push({
        kind: 'expression',
        from,
        to,
        value: {
          kind: 'element',
          tag: null,
          tagRange: { from, to: from },
          attributes: [],
          children: siblings.map((step) => step.value),
          from,
          to,
        },
      });
    }
    return {
      kind: 'component',
      name: name.text,
      parameters,
      acceptsChildren,
      body,
      from: start.from,
      to: body.to,
    };
  }

  private typeDeclaration(): Extract<Declaration, { kind: 'thing' }> {
    const start = this.take();
    if (start.text === 'thing')
      this.report(
        'type_keyword',
        'Types are declared with type. thing is the old word.',
        start,
        'type',
      );
    const name = this.expectIdent('Give this type a name.');
    if (this.acceptSymbol('{')) {
      const fields = this.fields(() => this.parameter(true));
      const end = this.expectSymbol('}', 'Close the type with }.');
      return { kind: 'thing', name: name.text, fields, from: start.from, to: end.to };
    }
    this.expectSymbol('=', 'Write type Name { fields } or type Name = Other.');
    const alias = this.typeExpr();
    return {
      kind: 'thing',
      name: name.text,
      fields: [{ name: '*alias', type: alias, from: name.from, to: this.previous.to }],
      from: start.from,
      to: this.previous.to,
    };
  }

  private actionDeclaration(): Extract<Declaration, { kind: 'action' }> {
    const start = this.take();
    const name = this.expectIdent('Name this action.');
    this.expectSymbol('(', 'Action inputs go in parentheses.');
    const parameters = this.parameters();
    this.expectSymbol(')', 'Close the input list with ).');
    const output = this.acceptSymbol(':') ? this.typeExpr() : undefined;
    const body = this.blockAfter('action');
    return {
      kind: 'action',
      name: name.text,
      parameters,
      output,
      body,
      from: start.from,
      to: body.to,
    };
  }

  private automationDeclaration(): Declaration {
    const start = this.take();
    const name = this.expectIdent('Name this automation.');
    let parameters: Parameter[] = [];
    if (this.acceptSymbol('(')) {
      parameters = this.parameters();
      this.expectSymbol(')', 'Close the automation inputs with ).');
    }
    let activation: Argument[] | undefined;
    let activationRange: SourceRange | undefined;
    const headerEnd = this.previous.to;
    this.skipSeparators();
    if (!this.isWord('with')) {
      this.keywordContext('on', headerEnd);
      this.keywordContext('with', headerEnd);
    }
    if (this.acceptWord('with')) {
      const from = this.previous.from;
      if (!this.acceptWord('activation'))
        this.report(
          'activation',
          'Write with activation(...) to set who the automation runs as.',
          this.peek,
        );
      this.expectSymbol('(');
      activation = this.arguments();
      const end = this.expectSymbol(')');
      activationRange = { from, to: end.to };
    }
    this.skipSeparators();
    if (activationRange) this.keywordContext('on', activationRange.to);
    const hasOn = this.acceptWord('on');
    const triggerStart = this.previous.to;
    if (!hasOn) {
      if (this.acceptWord('when'))
        this.report(
          'trigger',
          'Start the trigger with on. when and => are gone; the event is named event.',
          this.previous,
          'on',
        );
      else
        this.report(
          'trigger',
          'Write on and then the trigger, such as on command("Name").',
          this.peek,
        );
    }
    let triggerSource: Expression;
    if (this.recover && this.isSymbol('{'))
      triggerSource = this.missing({ ...this.peek, to: this.peek.from });
    else triggerSource = this.stoppedExpression();
    if (this.recover && hasOn)
      this.triggerRanges.push({ from: triggerStart, to: triggerSource.to });
    let where: Expression | undefined;
    if (hasOn) this.keywordContext('where', triggerSource.to);
    if (this.acceptWord('where')) where = this.stoppedExpression();
    if (this.isSymbol('=>')) {
      this.report(
        'binding',
        'The event is named event. Remove => and the binding name.',
        this.peek,
      );
      this.take();
      this.expectIdent();
    }
    const body = this.blockAfter('automation');
    return {
      kind: 'automation',
      name: name.text,
      parameters,
      activation,
      activationRange,
      trigger: { source: triggerSource, from: triggerSource.from, to: triggerSource.to },
      where,
      body,
      from: start.from,
      to: body.to,
    };
  }

  private statement(followed = false): Step {
    try {
      const step = this.statementBody(followed);
      if (this.isSymbol(';')) this.take();
      return step;
    } catch (error) {
      if (!(error instanceof ParseFailure)) throw error;
      this.synchronize();
      return {
        kind: 'expression',
        value: this.missing(this.peek),
        from: this.peek.from,
        to: this.peek.to,
      };
    }
  }

  private statementBody(followed: boolean): Step {
    if (this.isWord('let') || this.isWord('var')) return this.letStatement();
    if (this.isWord('if')) {
      const value = this.ifExpression(false);
      return { kind: 'expression', value, from: value.from, to: value.to };
    }
    if (this.isWord('for')) return this.forStatement();
    if (this.isWord('repeat')) return this.repeatStatement();
    if (this.isWord('try')) return this.tryStatement();
    if (this.isWord('retry')) return this.retryStatement();
    if (this.isWord('wait')) return this.waitStatement();
    if (this.isWord('return')) return this.returnStatement();
    if (this.isWord('fail')) return this.failStatement();
    if (this.isWord('stop') || this.isWord('skip') || this.isWord('break')) {
      const token = this.take();
      return { kind: token.text as 'stop' | 'skip' | 'break', from: token.from, to: token.to };
    }
    if (this.isWord('then')) {
      this.report('then', 'Newlines end statements. Remove then.', this.peek, '');
      this.take();
    }
    const value = this.expression();
    if (this.isSymbol('=')) {
      const eq = this.take();
      const assigned = this.expression();
      if (!isPlace(value))
        this.report(
          'assignment',
          'Assign a name or a field. = is not an expression operator; compare with ==.',
          eq,
          '==',
        );
      return { kind: 'assign', target: value, value: assigned, from: value.from, to: assigned.to };
    }
    if (followed && this.startsDiscouragedGroup(value))
      this.report(
        'new_statement',
        'This line starts a new statement. Put the value in a let, or join it to the previous line.',
        value,
      );
    return { kind: 'expression', value, from: value.from, to: value.to };
  }

  private startsDiscouragedGroup(value: Expression): boolean {
    const lineStart = this.source.lastIndexOf('\n', value.from - 1) + 1;
    const head = this.source.slice(lineStart, value.from).trim();
    if (head !== '') return false;
    const char = this.source[value.from];
    return char === '(' || char === '[';
  }

  private letStatement(): Step {
    const start = this.take();
    if (start.text === 'var')
      this.report('var', 'Use let. A let can be reassigned with =.', start, 'let');
    if (this.acceptSymbol('{')) {
      const bindings: import('./types').ObjectBinding[] = [];
      while (!this.eof && !this.isSymbol('}')) {
        const property = this.expectIdent('Name the imported field.');
        const name = this.acceptSymbol(':')
          ? this.expectIdent('Name the local binding.')
          : property;
        bindings.push({
          property: property.text,
          name: name.text,
          from: property.from,
          to: name.to,
        });
        if (!this.acceptSymbol(',')) break;
      }
      this.expectSymbol('}');
      this.expectSymbol('=');
      const value = this.expression();
      return { kind: 'bind', name: '', bindings, value, from: start.from, to: value.to };
    }
    const name = this.expectIdent('Name the value after let.');
    const type = this.acceptSymbol(':') ? this.typeExpr() : undefined;
    if (!this.acceptSymbol('='))
      this.report('let_value', 'let needs a value. Write let name = value.', this.peek);
    const value = this.expression();
    return { kind: 'bind', name: name.text, type, value, from: start.from, to: value.to };
  }

  private forStatement(): Step {
    const start = this.take();
    const first = this.expectIdent('Name the item: for item in list { ... }.');
    const names = [first.text];
    if (this.acceptSymbol(','))
      names.push(this.expectIdent('Name the index after the comma.').text);
    this.keywordContext('in', this.previous.to);
    if (!this.acceptWord('in')) this.report('for', 'Write for item in list { ... }.', this.peek);
    const collection = this.stoppedExpression();
    const body = this.blockAfter('for');
    return {
      kind: 'expression',
      value: { kind: 'for', names, collection, body, from: start.from, to: body.to },
      from: start.from,
      to: body.to,
    };
  }

  private repeatStatement(): Step {
    const start = this.take();
    const count = this.stoppedExpression();
    const body = this.blockAfter('repeat');
    return {
      kind: 'expression',
      value: {
        kind: 'repeat',
        args: [{ value: count, from: count.from, to: count.to }],
        body,
        from: start.from,
        to: body.to,
      },
      from: start.from,
      to: body.to,
    };
  }

  private tryStatement(): Step {
    const start = this.take();
    const body = this.blockAfter('try');
    if (!this.acceptWord('catch'))
      this.report('catch', 'try needs a catch block. Write catch problem { ... }.', this.peek);
    const name =
      this.isIdent() && !this.isWord('if') && this.tokens[this.index + 1]?.text === '{'
        ? this.take().text
        : undefined;
    const handler = this.blockAfter('catch');
    const value: Expression = {
      kind: 'try',
      body,
      name,
      handler,
      from: start.from,
      to: handler.to,
    };
    return { kind: 'expression', value, from: value.from, to: value.to };
  }

  private retryStatement(): Step {
    const start = this.take();
    this.expectSymbol('(', 'Write retry(attempts: 3, wait: 5.minutes) { ... }.');
    const args = this.arguments();
    this.expectSymbol(')');
    const body = this.blockAfter('retry');
    const value: Expression = { kind: 'retry', args, body, from: start.from, to: body.to };
    return { kind: 'expression', value, from: value.from, to: value.to };
  }

  private waitStatement(): Extract<Step, { kind: 'expression' }> {
    const start = this.take();
    this.keywordContext('until', start.to);
    let style: 'duration' | 'until' | 'job' | 'all' | 'any' = 'duration';
    if (this.acceptWord('until')) style = 'until';
    else if (this.acceptWord('for')) {
      style = 'job';
      if (this.acceptWord('all')) style = 'all';
      else if (this.acceptWord('any')) style = 'any';
    }
    const target = this.expression();
    let limit: Expression | undefined;
    if (style === 'duration' || style === 'until') this.keywordContext('up', target.to);
    if (this.isWord('up')) this.keywordContext('to', this.peek.to, this.tokens[this.index + 1]);
    if (this.isWord('up') && this.tokens[this.index + 1]?.text === 'to') {
      this.take();
      this.take();
      limit = this.expression();
    }
    const value: Expression = {
      kind: 'wait',
      style,
      target,
      limit,
      from: start.from,
      to: (limit ?? target).to,
    };
    return { kind: 'expression', value, from: value.from, to: value.to };
  }

  private returnStatement(): Step {
    const start = this.take();
    if (this.isSymbol(';') || this.isSymbol('}') || this.eof) {
      const next = this.peek;
      if (
        next.kind !== 'eof' &&
        next.text !== '}' &&
        next.text !== ';' &&
        this.source[start.to] === '\n'
      )
        this.report(
          'bare_return',
          'This line can never run. A bare return ends the line. Did you mean to return the next value on the same line?',
          { from: next.from, to: next.to },
        );
      return { kind: 'return', from: start.from, to: start.to };
    }
    const value = this.expression();
    return { kind: 'return', value, from: start.from, to: value.to };
  }

  private failStatement(): Step {
    const start = this.take();
    const value = this.expression();
    return { kind: 'fail', value, from: start.from, to: value.to };
  }

  private ifExpression(requireElse: boolean): Expression {
    const start = this.take();
    const condition = this.stoppedExpression();
    if (this.isSymbol('=')) {
      const eq = this.take();
      this.report(
        'assignment_in_condition',
        'This if needs a yes/no question, but = sets a value. Did you mean to compare? Use ==.',
        eq,
        '==',
      );
      this.expression();
    }
    const yes = this.blockAfter('if');
    let no: Block | Expression | undefined;
    if (this.acceptWord('else')) {
      no = this.isWord('if') ? this.ifExpression(requireElse) : this.blockAfter('else');
    } else if (requireElse) {
      this.report('if_else', 'An if expression needs else, so every path has a value.', this.peek);
    }
    return { kind: 'if', condition, yes, no, from: start.from, to: (no ?? yes).to };
  }

  private expression(): Expression {
    return this.or();
  }

  private stoppedExpression(): Expression {
    const previous = this.blockStop;
    this.blockStop = true;
    try {
      return this.expression();
    } finally {
      this.blockStop = previous;
    }
  }

  private or(): Expression {
    let left = this.and();
    while (this.isWord('or') || this.isSymbol('||')) {
      const op = this.take();
      if (op.text === '||') this.report('or', 'Write or. || is not an operator here.', op, 'or');
      const right = this.and();
      left = this.binary('or', left, right);
    }
    return left;
  }

  private and(): Expression {
    let left = this.not();
    while (this.isWord('and') || this.isSymbol('&&')) {
      const op = this.take();
      if (op.text === '&&') this.report('and', 'Write and. && is not an operator here.', op, 'and');
      const right = this.not();
      left = this.binary('and', left, right);
    }
    return left;
  }

  private not(): Expression {
    if (this.isWord('not') || this.isSymbol('!')) {
      const op = this.take();
      if (op.text === '!') this.report('not', 'Write not. ! is not an operator here.', op, 'not');
      const value = this.not();
      return { kind: 'unary', operator: 'not', value, from: op.from, to: value.to };
    }
    return this.compare();
  }

  private compare(): Expression {
    const left = this.coalesce();
    if (this.isWord('is')) return this.isTest(left);
    const operators = ['==', '!=', '<', '<=', '>', '>=', '===', '!=='];
    if (!this.isSymbol(...operators)) return left;
    const op = this.take();
    let operator = op.text;
    if (operator === '===') {
      this.report('equality', 'Write ==. There is no separate strict equality.', op, '==');
      operator = '==';
    }
    if (operator === '!==') {
      this.report('equality', 'Write !=. There is no separate strict inequality.', op, '!=');
      operator = '!=';
    }
    const right = this.coalesce();
    if (this.isSymbol(...operators))
      this.report(
        'comparison_chain',
        'Comparisons do not chain. Write a < b and b < c.',
        this.peek,
      );
    return this.binary(operator, left, right);
  }

  private isTest(value: Expression): Expression {
    const start = this.take();
    const negated = this.acceptWord('not');
    if (
      this.acceptWord('empty') ||
      (this.isWord('not') && this.tokens[this.index + 1]?.text === 'empty')
    ) {
      if (this.isWord('not')) {
        this.take();
        this.take();
        this.report('is_set', 'Write is set. is not empty means the same thing.', start, 'is set');
        return {
          kind: 'is',
          value,
          negated: false,
          test: 'set',
          from: value.from,
          to: this.previous.to,
        };
      }
      return { kind: 'is', value, negated, test: 'empty', from: value.from, to: this.previous.to };
    }
    if (this.acceptWord('set'))
      return { kind: 'is', value, negated, test: 'set', from: value.from, to: this.previous.to };
    const from = this.peek.from;
    const type = this.typeAtom();
    this.typeRanges.push({ from, to: Math.max(from, this.previous.to) });
    return { kind: 'is', value, negated, test: type, from: value.from, to: this.previous.to };
  }

  private coalesce(): Expression {
    let left = this.additive();
    while (this.isSymbol('??')) {
      this.take();
      const right = this.additive();
      left = this.binary('??', left, right);
    }
    return left;
  }

  private additive(): Expression {
    let left = this.term();
    while (this.isSymbol('+', '-')) {
      const op = this.take();
      const right = this.term();
      left = this.binary(op.text, left, right);
    }
    return left;
  }

  private term(): Expression {
    let left = this.unary();
    while (this.isSymbol('*', '/', '%')) {
      if (this.isSymbol('%') && !this.startsExpression(this.tokens[this.index + 1])) {
        const op = this.take();
        this.report(
          'percent',
          'Percent is written with the .percent suffix, like other quantities. Write 25.percent.',
          op,
          '.percent',
        );
        left = {
          kind: 'member',
          object: left,
          key: { kind: 'literal', value: 'percent', format: 'text', from: op.from, to: op.to },
          from: left.from,
          to: op.to,
        };
        continue;
      }
      const op = this.take();
      const right = this.unary();
      left = this.binary(op.text, left, right);
    }
    return left;
  }

  private unary(): Expression {
    if (this.isSymbol('-', '+')) {
      const op = this.take();
      const value = this.unary();
      return { kind: 'unary', operator: op.text, value, from: op.from, to: value.to };
    }
    return this.postfix(this.primary());
  }

  private postfix(value: Expression): Expression {
    let current = value;
    while (this.isSymbol('.', '?.', '(', '[')) {
      if (this.isSymbol('(')) {
        this.take();
        const args = this.arguments();
        const end = this.expectSymbol(')');
        current = this.call(this.callName(current), args, current, current.from, end.to);
        continue;
      }
      if (this.isSymbol('[')) {
        this.take();
        const key = this.expression();
        const end = this.expectSymbol(']');
        current = {
          kind: 'member',
          object: current,
          key,
          property: true,
          from: current.from,
          to: end.to,
        };
        continue;
      }
      const optional = this.peek.text === '?.';
      this.take();
      if (!this.isIdent()) {
        this.report('member', 'Write .name after the dot.', this.peek);
        if (this.recover) {
          const key: Expression = {
            kind: 'literal',
            value: '',
            format: 'text',
            from: this.previous.to,
            to: this.previous.to,
          };
          current = {
            kind: 'member',
            object: current,
            key,
            optional,
            from: current.from,
            to: key.to,
          };
        }
        break;
      }
      const name = this.take();
      if (this.isSymbol('(')) {
        this.take();
        const args = this.arguments();
        const end = this.expectSymbol(')');
        const callee: Expression = {
          kind: 'member',
          object: current,
          key: { kind: 'literal', value: name.text, format: 'text', from: name.from, to: name.to },
          optional,
          from: current.from,
          to: name.to,
        };
        current = this.call(
          name.text,
          [{ value: current, from: current.from, to: current.to }, ...args],
          callee,
          current.from,
          end.to,
          true,
        );
        continue;
      }
      current = {
        kind: 'member',
        object: current,
        key: { kind: 'literal', value: name.text, format: 'text', from: name.from, to: name.to },
        optional,
        from: current.from,
        to: name.to,
      };
    }
    return current;
  }

  private callName(value: Expression): string {
    if (value.kind === 'variable') return value.name;
    if (
      value.kind === 'member' &&
      value.key.kind === 'literal' &&
      typeof value.key.value === 'string'
    )
      return value.key.value;
    return '';
  }

  private primary(): Expression {
    if (this.isSymbol('@')) {
      const start = this.take();
      if (!this.acceptWord('import'))
        this.report('import', 'Use @import with one literal module name.', this.peek);
      this.expectSymbol('(');
      const token = this.take();
      const raw = token.value ?? '';
      if (token.kind !== 'string' || /[{}]/.test(raw.replace(/\{\{|\}\}/g, '')))
        this.report(
          'import_literal',
          '@import accepts one literal string without interpolation.',
          token,
        );
      const specifier = unescapeText(raw.replace(/\{\{/g, '{').replace(/\}\}/g, '}'));
      const end = this.expectSymbol(')', '@import accepts exactly one literal string.');
      return { kind: 'import', specifier, from: start.from, to: end.to };
    }
    if (this.recover && (this.eof || this.isSymbol(')', ']', '}', ',', ';')))
      return this.missing({ ...this.peek, to: this.peek.from });
    if (this.looksLikeLambda()) return this.lambda();
    if (this.peek.kind === 'markup_open') return this.element();
    if (this.isWord('if')) return this.ifExpression(false);
    if (this.isWord('async')) return this.asyncExpression();
    if (this.isWord('wait')) return this.waitStatement().value;
    if (this.isSymbol('.')) return this.leadingDot();
    if (this.isSymbol('(')) {
      const start = this.take();
      const stopped = this.blockStop;
      this.blockStop = false;
      const value = this.expression();
      this.blockStop = stopped;
      const end = this.expectSymbol(')');
      return { ...value, from: start.from, to: end.to };
    }
    if (this.isSymbol('[')) return this.list();
    if (this.isSymbol('{')) return this.record();
    if (this.isIdent() && this.tokens[this.index + 1]?.text === '{' && !this.blockStop)
      return this.record(this.take().text);
    if (this.isWord('true') || this.isWord('false')) {
      const token = this.take();
      return {
        kind: 'literal',
        value: token.text === 'true',
        format: 'boolean',
        from: token.from,
        to: token.to,
      };
    }
    if (this.isWord('empty')) {
      const token = this.take();
      return { kind: 'literal', value: null, format: 'empty', from: token.from, to: token.to };
    }
    if (this.isWord('null') || this.isWord('nothing')) {
      const token = this.take();
      this.report('empty', 'Use empty. There is no null or nothing.', token, 'empty');
      return { kind: 'literal', value: null, format: 'empty', from: token.from, to: token.to };
    }
    const token = this.take();
    if (token.kind === 'number')
      return {
        kind: 'literal',
        value: token.value ?? token.text,
        format: 'number',
        from: token.from,
        to: token.to,
      };
    if (token.kind === 'time')
      return {
        kind: 'literal',
        value: token.value ?? token.text,
        format: 'time',
        from: token.from,
        to: token.to,
      };
    if (token.kind === 'string') return this.template(token);
    if (token.kind === 'reference' && token.reference)
      return { kind: 'reference', reference: token.reference, from: token.from, to: token.to };
    if (token.kind === 'ident') {
      if (token.text === '->' || this.isSymbol('->'))
        this.report('pipeline', 'Use .method() instead of ->.', token);
      return { kind: 'variable', name: token.text, from: token.from, to: token.to };
    }
    if (token.text === '->') {
      this.report('pipeline', 'Use .method() instead of ->.', token);
      return this.missing(token);
    }
    this.report('value', 'Enter a value, a name, or a call.', token);
    return this.missing(token);
  }

  private tagName(): { name: string; range: SourceRange } {
    const start = this.expectIdent('Use a catalogue or composite component name.');
    let name = start.text;
    while (this.acceptSymbol('.')) name += `.${this.expectIdent('Name the subcomponent.').text}`;
    return { name, range: { from: start.from, to: this.previous.to } };
  }

  private element(): ElementExpression {
    const start = this.take();
    const fragment = this.isSymbol('>');
    const name = fragment
      ? { name: null, range: { from: start.from, to: start.to } }
      : this.tagName();
    const attributes: MarkupAttribute[] = [];
    while (!this.eof && !this.isSymbol('>', '/>') && !this.isKind('markup_error')) {
      const before = this.index;
      const token = this.expectIdent(
        'Use name="text", name={value}, bind:value={state}, or on:press={handler}.',
      );
      let kind: MarkupAttribute['kind'] = 'prop';
      let attributeName = token.text;
      if (this.acceptSymbol(':')) {
        if (token.text !== 'bind' && token.text !== 'on')
          this.report('attribute', 'Only bind: and on: attribute prefixes are supported.', token);
        else kind = token.text;
        attributeName = this.expectIdent('Name the bound property or event.').text;
      }
      const nameRange = { from: token.from, to: this.previous.to };
      let value: Expression = { kind: 'literal', value: true, format: 'boolean', ...nameRange };
      if (this.acceptSymbol('=')) {
        if (this.peek.kind === 'string') value = this.template(this.take());
        else {
          this.expectSymbol('{', 'Put an attribute expression inside { }.');
          this.skipSeparators();
          value = this.expression();
          this.skipSeparators();
          this.expectSymbol('}');
        }
      } else if (kind !== 'prop')
        this.report('attribute', `${token.text}: needs an expression in { }.`, nameRange);
      attributes.push({
        kind,
        name: attributeName,
        nameRange,
        value,
        from: token.from,
        to: this.previous.to,
      });
      if (this.index === before) this.take();
    }
    const children: ElementExpression['children'] = [];
    const finish = (): ElementExpression => ({
      kind: 'element',
      tag: name.name,
      tagRange: name.range,
      attributes,
      children,
      from: start.from,
      to: this.previous.to,
    });
    if (this.acceptSymbol('/>')) return finish();
    if (this.isKind('markup_error')) {
      this.take();
      this.report('markup', 'Close this element with a matching tag or />.', start);
      return finish();
    }
    this.expectSymbol('>');
    while (!this.eof && !this.isKind('markup_close', 'markup_error')) {
      const before = this.index;
      if (this.peek.kind === 'markup_text') {
        const token = this.take();
        const text = markupWhitespace(token.text).replace(/\{\{/g, '{').replace(/\}\}/g, '}');
        if (text) children.push({ kind: 'markup_text', text, from: token.from, to: token.to });
      } else if (this.peek.kind === 'markup_open') children.push(this.element());
      else {
        this.expectSymbol('{', 'Put a child expression inside { }.');
        this.skipSeparators();
        children.push(this.expression());
        this.skipSeparators();
        this.expectSymbol('}');
      }
      if (this.index === before) this.take();
    }
    if (this.eof || this.isKind('markup_error')) {
      if (!this.eof) this.take();
      this.report('markup', 'Close this element with its matching tag.', start);
      return finish();
    }
    this.take();
    const closing = this.isSymbol('>') ? null : this.tagName().name;
    if (closing !== name.name)
      this.report(
        'markup_tag',
        `Close ${name.name ?? 'this fragment'} with </${name.name ?? ''}>.`,
        this.previous,
      );
    this.expectSymbol('>');
    this.node();
    return finish();
  }

  private leadingDot(): Expression {
    const dot = this.take();
    const object: Expression = { kind: 'variable', name: '.', from: dot.from, to: dot.to };
    if (this.isSymbol('[')) {
      this.take();
      const key = this.expression();
      const end = this.expectSymbol(']');
      return { kind: 'member', object, key, property: true, from: dot.from, to: end.to };
    }
    if (!this.isIdent() || ['is', 'and', 'or', 'else', 'catch'].includes(this.peek.text))
      return object;
    const name = this.take();
    if (this.isSymbol('(')) {
      this.take();
      const args = this.arguments();
      const end = this.expectSymbol(')');
      return this.call(
        name.text,
        [{ value: object, from: object.from, to: object.to }, ...args],
        {
          kind: 'member',
          object,
          key: { kind: 'literal', value: name.text, format: 'text', from: name.from, to: name.to },
          from: dot.from,
          to: name.to,
        },
        dot.from,
        end.to,
        true,
      );
    }
    return {
      kind: 'member',
      object,
      key: { kind: 'literal', value: name.text, format: 'text', from: name.from, to: name.to },
      from: dot.from,
      to: name.to,
    };
  }

  private lambda(): Expression {
    const start = this.peek;
    const parameters: Expression extends never
      ? never
      : { name: string; type?: ScriptType; from: number; to: number }[] = [];
    if (this.isSymbol('(')) {
      this.take();
      if (!this.isSymbol(')')) {
        do {
          const name = this.expectIdent('Name the lambda input.');
          const type = this.acceptSymbol(':') ? this.typeExpr() : undefined;
          parameters.push({ name: name.text, type, from: name.from, to: this.previous.to });
        } while (this.acceptSymbol(','));
      }
      this.expectSymbol(')');
    } else {
      const name = this.expectIdent();
      parameters.push({ name: name.text, from: name.from, to: name.to });
    }
    this.expectSymbol('=>', 'Write => before the lambda body.');
    const body = this.isSymbol('{') ? this.block() : this.expression();
    return { kind: 'lambda', parameters, body, from: start.from, to: body.to };
  }

  private asyncExpression(): Expression {
    const start = this.take();
    const body = this.isSymbol('{') ? this.block() : this.postfix(this.primary());
    return { kind: 'async', body, from: start.from, to: body.to };
  }

  private list(): Expression {
    const start = this.take();
    const items: Expression[] = [];
    while (!this.isSymbol(']') && !this.eof) {
      items.push(this.expression());
      if (!this.acceptSymbol(',')) break;
    }
    const end = this.expectSymbol(']');
    return { kind: 'array', items, from: start.from, to: end.to };
  }

  private record(name?: string): Expression {
    const start = name ? this.previous : this.peek;
    this.expectSymbol('{');
    const entries: { key: string; value: Expression }[] = [];
    while (!this.isSymbol('}') && !this.eof) {
      this.skipSeparators();
      if (this.isSymbol('}')) break;
      const before = this.index;
      const key = this.expectIdent('Name the field.');
      this.expectSymbol(':');
      entries.push({ key: key.text, value: this.expression() });
      if (!this.acceptSymbol(',') && !this.acceptSymbol(';')) {
        if (!this.isSymbol('}'))
          this.report('separator', 'Separate fields with commas or newlines.', this.peek);
      }
      if (this.recover && this.index === before) this.take();
    }
    const end = this.expectSymbol('}');
    const record: Expression = {
      kind: 'object',
      entries,
      from: name
        ? start.from
        : (this.tokens.find((token) => token.text === '{')?.from ?? start.from),
      to: end.to,
    };
    if (!name) return { ...record, from: start.from };
    return this.call(
      name,
      [{ value: record, from: record.from, to: record.to }],
      { kind: 'variable', name, from: start.from, to: start.to },
      start.from,
      end.to,
    );
  }

  private template(token: Token): Expression {
    const raw = token.value ?? '';
    if (!raw.includes('{') && !raw.includes('}}')) {
      return {
        kind: 'literal',
        value: unescapeText(raw),
        format: 'text',
        from: token.from,
        to: token.to,
      };
    }
    const parts: Expression[] = [];
    let interpolated = false;
    let text = '';
    let cursor = 0;
    const base = token.from + 1;
    const pushText = () => {
      if (!text) return;
      const value = unescapeText(text);
      parts.push({
        kind: 'literal',
        value,
        format: 'text',
        from: base + cursor - text.length,
        to: base + cursor,
      });
      text = '';
    };
    while (cursor < raw.length) {
      if (raw[cursor] === '{' && raw[cursor + 1] === '{') {
        text += '{';
        cursor += 2;
        continue;
      }
      if (raw[cursor] === '}' && raw[cursor + 1] === '}') {
        text += '}';
        cursor += 2;
        continue;
      }
      if (raw[cursor] === '{') {
        pushText();
        const inner = matchingBrace(raw, cursor);
        const end = Math.min(inner + 1, raw.length);
        const from = base + cursor + 1;
        const to = base + inner;
        const innerComments: SourceRange[] = [];
        const tokens = lex(this.source.slice(from, to), innerComments).map((item) => shift(item, from));
        const comments = innerComments.map((range) => ({ from: range.from + from, to: range.to + from }));
        const nested = new Parser(this.source, tokens, this.recover);
        let expression: Expression | undefined;
        try {
          if (!nested.diagnostics.length) expression = nested.expression();
          while (nested.peek.kind === 'semi') nested.take();
          if (!nested.eof)
            nested.report('interpolation', 'Use one complete expression inside interpolation braces.', nested.peek);
          if (nested.hasMissingValue)
            nested.report('interpolation', 'Complete the expression inside interpolation braces.', nested.peek);
          if (token.unterminated || inner === raw.length)
            nested.report('interpolation', 'Close the interpolation and its containing text.', nested.peek);
        } catch {
          // Invalid embedded expressions keep the language's literal-brace fallback.
          expression = undefined;
        }
        if (this.recover) this.embeddedComments.push(...comments, ...nested.embeddedComments);
        if (expression && this.recover) {
          const recovered = nested.diagnostics.length > 0;
          const embedded = tokens.filter((item) => item.kind !== 'eof');
          this.interpolations.push({
            from,
            to,
            expression,
            tokens: embedded,
            comments,
            typeRanges: nested.typeRanges,
            keywordContexts: nested.keywordContexts,
            ...(recovered ? { recovered } : {}),
          });
          for (const interpolation of nested.interpolations)
            this.interpolations.push({ ...interpolation, ...(recovered ? { recovered } : {}) });
          if (!recovered) {
            this.embeddedTokens.push(...embedded, ...nested.embeddedTokens);
            this.typeRanges.push(...nested.typeRanges);
            this.keywordContexts.push(...nested.keywordContexts);
          }
        }
        if (!expression || nested.diagnostics.length) {
          text += raw.slice(cursor, end);
          cursor = end;
          continue;
        }
        parts.push(expression);
        interpolated = true;
        cursor = end;
        continue;
      }
      text += raw[cursor];
      cursor++;
    }
    pushText();
    if (!interpolated) {
      const value = parts
        .map((part) => (part.kind === 'literal' ? String(part.value ?? '') : ''))
        .join('');
      return { kind: 'literal', value, format: 'text', from: token.from, to: token.to };
    }
    if (!parts.length)
      return { kind: 'literal', value: '', format: 'text', from: token.from, to: token.to };
    const start: Expression = {
      kind: 'literal',
      value: '',
      format: 'text',
      from: token.from,
      to: token.from + 1,
    };
    return parts.reduce((left, right) => this.binary('+', left, right), start);
  }

  private call(
    name: string,
    args: Argument[],
    callee: Expression | undefined,
    from: number,
    to: number,
    method = false,
  ): Expression {
    if (name) {
      try {
        assertFormulaKey(name);
      } catch {
        this.report('name', `“${name}” is not a usable name.`, { from, to });
      }
    }
    this.node();
    return { kind: 'call', name, callee, args, method, from, to };
  }

  private arguments(): Argument[] {
    const args: Argument[] = [];
    if (this.isSymbol(')') || this.isSymbol('}') || this.eof) return args;
    do {
      if (this.isSymbol(')') || this.isSymbol('}')) break;
      const named = this.isIdent() && this.tokens[this.index + 1]?.text === ':';
      if (named) {
        const name = this.take();
        this.take();
        const value = this.expression();
        args.push({ name: name.text, value, from: name.from, to: value.to });
      } else {
        const value = this.expression();
        args.push({ value, from: value.from, to: value.to });
      }
    } while (this.acceptSymbol(','));
    return args;
  }

  private parameters(): Parameter[] {
    const parameters: Parameter[] = [];
    if (this.isSymbol(')')) return parameters;
    do {
      if (this.isSymbol(')')) break;
      parameters.push(this.parameter(false));
    } while (this.acceptSymbol(','));
    return parameters;
  }

  private parameter(allowValue: boolean): Parameter {
    const name = this.expectIdent('Name this input.');
    this.expectSymbol(':', 'Write name: Type.');
    const type = this.typeExpr();
    const fallback = this.acceptSymbol('=') ? this.expression() : undefined;
    void allowValue;
    return { name: name.text, type, default: fallback, from: name.from, to: this.previous.to };
  }

  private fields<T>(read: () => T): T[] {
    const items: T[] = [];
    while (!this.isSymbol('}') && !this.eof) {
      this.skipSeparators();
      if (this.isSymbol('}')) break;
      const before = this.index;
      items.push(read());
      if (!this.acceptSymbol(',') && !this.acceptSymbol(';') && !this.isSymbol('}'))
        this.report('separator', 'Separate fields with commas or newlines.', this.peek);
      if (this.recover && this.index === before) this.take();
    }
    return items;
  }

  private typeExpr(): ScriptType {
    const from = this.peek.from;
    const value = this.readTypeExpr();
    this.typeRanges.push({ from, to: Math.max(from, this.previous.to) });
    return value;
  }

  private readTypeExpr(): ScriptType {
    let type = this.typeAtom();
    if (!this.isSymbol('|')) return type;
    const args = [type];
    while (this.acceptSymbol('|')) args.push(this.typeAtom());
    type = { name: 'Union', args };
    return type;
  }

  private typeAtom(): ScriptType {
    if (this.isWord('true') || this.isWord('false')) {
      const token = this.take();
      const value: ScriptType = { name: 'Literal', literal: token.text === 'true' };
      return this.acceptSymbol('?') ? { name: 'Optional', args: [value] } : value;
    }
    if (this.acceptSymbol('(')) {
      const parameters: ScriptType[] = [];
      if (!this.isSymbol(')')) {
        do {
          parameters.push(this.typeExpr());
        } while (this.acceptSymbol(','));
      }
      this.expectSymbol(')');
      let value: ScriptType;
      if (this.acceptSymbol('=>')) value = { name: 'Action', parameters, args: [this.typeExpr()] };
      else if (parameters.length === 1) value = parameters[0]!;
      else {
        this.report('type', 'An action type needs a result: (Text) => Unit.', this.previous);
        value = { name: 'Unknown' };
      }
      return this.acceptSymbol('?') ? { name: 'Optional', args: [value] } : value;
    }
    if (this.acceptSymbol('{')) {
      const fields = this.fields(() => this.parameter(false));
      this.expectSymbol('}');
      const value: ScriptType = {
        name: 'Record',
        fields: Object.fromEntries(fields.map((field) => [field.name, field.type])),
        ...(this.recover
          ? {
              fieldRanges: Object.fromEntries(fields.map((field) => [field.name, {
                from: field.from,
                to: field.from + field.name.length,
              }])),
            }
          : {}),
      };
      return this.acceptSymbol('?') ? { name: 'Optional', args: [value] } : value;
    }
    if (this.isSymbol('"') || this.peek.kind === 'string') {
      const token = this.take();
      const text = unescapeText(token.value ?? token.text.slice(1, -1));
      const optional = this.acceptSymbol('?');
      const literal: ScriptType = { name: 'Literal', literal: text };
      return optional ? { name: 'Optional', args: [literal] } : literal;
    }
    if (this.peek.kind === 'number') {
      const token = this.take();
      const literal: ScriptType = { name: 'Literal', literal: Number(token.value) };
      return this.acceptSymbol('?') ? { name: 'Optional', args: [literal] } : literal;
    }
    const name = this.expectIdent('Write a type, such as Text, Number, or Money.');
    let typeName = name.text;
    while (this.acceptSymbol('.')) typeName += `.${this.expectIdent().text}`;
    if (typeName === 'String') {
      this.report(
        'string_type',
        'There is no type called String. Text is the type for text.',
        name,
        'Text',
      );
      typeName = 'Text';
    } else if (typeName === 'Integer' || typeName === 'Decimal') {
      this.report('number_type', `${typeName} is now Number, an exact decimal.`, name, 'Number');
      typeName = 'Number';
    } else if (typeName === 'Percentage') typeName = 'Percent';
    let type: ScriptType = { name: typeName };
    if (this.acceptSymbol('<')) {
      const args = [this.typeExpr()];
      while (this.acceptSymbol(',')) args.push(this.typeExpr());
      this.expectSymbol('>');
      type = { name: typeName, args };
    }
    if (this.acceptSymbol('?')) type = { name: 'Optional', args: [type] };
    return type;
  }

  private block(): Block {
    const start = this.expectSymbol('{', 'Start the block with { on this line.');
    const steps: Step[] = [];
    let returned = false;
    while (!this.isSymbol('}') && !this.eof) {
      this.skipSeparators();
      if (this.isSymbol('}')) break;
      const before = this.index;
      const step = this.statement(steps.length > 0);
      if (returned)
        this.report(
          'after_return',
          'This line can never run. A return ends the block. Move it above the return, or return it.',
          step,
        );
      if (step.kind === 'return') returned = true;
      steps.push(step);
      if (this.recover && this.index === before) this.take();
    }
    const end = this.expectSymbol('}', 'Close the block with }.');
    return { kind: 'block', steps, from: start.from, to: end.to };
  }

  private blockAfter(name: string): Block {
    this.skipSeparators();
    if (!this.isSymbol('{')) this.report('brace', `Put { on the same line as ${name}.`, this.peek);
    else if (this.line(this.previous) !== this.line(this.peek))
      this.report('brace', `Put { on the same line as ${name}.`, this.peek);
    return this.block();
  }

  private binary(operator: string, left: Expression, right: Expression): Expression {
    this.node();
    return { kind: 'binary', operator, left, right, from: left.from, to: right.to };
  }

  private missing(token: Token): Expression {
    this.hasMissingValue = true;
    return { kind: 'literal', value: null, format: 'empty', from: token.from, to: token.to };
  }

  private node() {
    if (++this.nodes > formulaLimits.nodes)
      throw new ScriptError([
        diagnostic(
          this.source,
          'source_limit',
          'This script is too complex. Split it into smaller actions.',
          this.peek,
        ),
      ]);
  }

  private looksLikeLambda(): boolean {
    if (this.isIdent() && this.tokens[this.index + 1]?.text === '=>') return true;
    if (!this.isSymbol('(')) return false;
    let depth = 0;
    for (let index = this.index; index < this.tokens.length; index++) {
      const token = this.tokens[index]!;
      if (token.text === '(') depth++;
      else if (token.text === ')') {
        depth--;
        if (depth === 0) return this.tokens[index + 1]?.text === '=>';
      }
    }
    return false;
  }

  private startsExpression(token: Token | undefined): boolean {
    if (!token) return false;
    if (token.kind === 'markup_open') return true;
    if (
      token.kind === 'number' ||
      token.kind === 'string' ||
      token.kind === 'time' ||
      token.kind === 'reference'
    )
      return true;
    if (token.kind === 'ident') return !['else', 'catch', 'and', 'or'].includes(token.text);
    return (
      ['(', '[', '{', '.', '-', 'not'].includes(token.text) ||
      token.text === 'if' ||
      token.text === 'async'
    );
  }

  private skipSeparators() {
    while (this.isSymbol(';')) this.take();
  }

  private synchronize() {
    while (!this.eof && !this.isSymbol(';') && !this.isSymbol('}')) this.index++;
    if (this.isSymbol(';')) this.index++;
  }

  private report(code: string, message: string, range: SourceRange, fix?: string) {
    if (code === 'markup' && this.diagnostics.some((diagnostic) => diagnostic.code === 'markup'))
      return;
    const item = diagnostic(this.source, code, message, range);
    if (fix !== undefined) item.fix = fix;
    if (!this.diagnostics.some((existing) => existing.from === item.from && existing.code === code))
      this.diagnostics.push(item);
  }

  private keywordContext(word: string, from: number, next = this.peek) {
    if (!this.recover) return;
    const to = next.kind === 'ident' ? next.to : next.from;
    this.keywordContexts.push({ word, from, to });
  }

  private line(token: SourceRange): number {
    return this.source.slice(0, token.from).split('\n').length;
  }

  private get peek(): Token {
    return this.tokens[this.index] ?? this.tokens.at(-1)!;
  }
  private get previous(): Token {
    return this.tokens[Math.max(0, this.index - 1)]!;
  }
  private get eof(): boolean {
    return this.peek.kind === 'eof';
  }
  private take(): Token {
    const token = this.peek;
    if (token.kind !== 'eof') this.index++;
    if (token.kind === 'string' && token.unterminated)
      this.report('string', 'Close this text with its matching quote. Use \\n for a newline.', token);
    if (token.text === 'unclosed-comment')
      this.report('comment', 'Close this comment with */.', token);
    if (
      token.kind === 'symbol' &&
      token.text.length === 1 &&
      !'()[]{}.,:;+-*/%<>=?!|@'.includes(token.text) &&
      token.text !== '\n'
    )
      this.report('character', `Unexpected character “${token.text}”.`, token);
    return token;
  }
  private isSymbol(...texts: string[]): boolean {
    return (
      texts.includes(this.peek.text) && ['symbol', 'semi', 'markup_end'].includes(this.peek.kind)
    );
  }
  private isWord(text: string): boolean {
    return this.peek.kind === 'ident' && this.peek.text === text;
  }
  private isKind(...kinds: Token['kind'][]): boolean {
    return kinds.includes(this.peek.kind);
  }
  private isIdent(): boolean {
    return this.peek.kind === 'ident';
  }
  private acceptSymbol(text: string): boolean {
    if (!this.isSymbol(text)) return false;
    this.take();
    return true;
  }
  private acceptWord(text: string): boolean {
    if (!this.isWord(text)) return false;
    this.take();
    return true;
  }
  private expectSymbol(text: string, message = `Expected “${text}”.`): Token {
    if (this.isSymbol(text)) return this.take();
    this.report('expected', message, this.peek);
    if (this.recover) return { kind: 'symbol', text, from: this.peek.from, to: this.peek.from };
    throw new ParseFailure();
  }
  private expectIdent(message = 'Expected a name.'): Token {
    if (this.isIdent()) return this.take();
    this.report('expected', message, this.peek);
    if (this.recover) return { kind: 'ident', text: '', from: this.peek.from, to: this.peek.from };
    throw new ParseFailure();
  }
}

function isPlace(value: Expression): boolean {
  if (value.kind === 'variable') return value.name !== '.';
  if (value.kind === 'member') return isPlace(value.object);
  return false;
}

function unescapeText(value: string): string {
  return value.replace(/\\(["'\\/bfnrt])/g, (_, code: string) => {
    const map: Record<string, string> = {
      '"': '"',
      "'": "'",
      '\\': '\\',
      '/': '/',
      b: '\b',
      f: '\f',
      n: '\n',
      r: '\r',
      t: '\t',
    };
    return map[code] ?? code;
  });
}

function matchingBrace(source: string, open: number): number {
  let depth = 0;
  for (let index = open; index < source.length; index++) {
    if (source[index] === '"' || source[index] === "'") {
      index = scanString(source, index).to - 1;
      continue;
    }
    if (source[index] === '<' && /[A-Za-z_>]/.test(source[index + 1] ?? '')) {
      const prefix = source.slice(open + 1, index);
      const before = prefix.trimEnd();
      const newStatement = prefix.slice(before.length).includes('\n');
      if (
        newStatement ||
        !/[A-Za-z0-9_)\]}]$/.test(before) ||
        /\b(?:return|else|and|or)$/.test(before)
      ) {
        index = scanMarkup(source, index).to - 1;
        continue;
      }
    }
    if (source.startsWith('//', index)) {
      while (index < source.length && source[index] !== '\n') index++;
      continue;
    }
    if (source.startsWith('/*', index)) {
      const close = source.indexOf('*/', index + 2);
      if (close < 0) return source.length;
      index = close + 1;
      continue;
    }
    if (source[index] === '{') depth++;
    else if (source[index] === '}') {
      depth--;
      if (depth === 0) return index;
    }
  }
  return source.length;
}

function markupWhitespace(raw: string): string {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  return lines
    .map((line, index) => {
      let value = line.replace(/\t/g, ' ');
      if (index > 0) value = value.replace(/^ +/, '');
      if (index < lines.length - 1) value = value.replace(/ +$/, '');
      return value;
    })
    .filter(Boolean)
    .join(' ');
}

function shift(token: Token, offset: number): Token {
  const reference = token.reference
    ? { ...token.reference, from: token.reference.from + offset, to: token.reference.to + offset }
    : undefined;
  return {
    ...token,
    from: token.from + offset,
    to: token.to + offset,
    ...(reference ? { reference } : {}),
  };
}

export interface ParsedScript {
  program: ScriptProgram;
  diagnostics: Diagnostic[];
}

function parseFileResult(source: string): ParsedScript {
  if (source.length > formulaLimits.chars) {
    const item = diagnostic(
      source,
      'source_limit',
      `Use at most ${formulaLimits.chars} source characters.`,
    );
    return {
      program: {
        kind: 'program',
        version: languageVersion,
        source,
        from: 0,
        to: source.length,
        declarations: [],
        body: { kind: 'block', steps: [], from: 0, to: source.length },
        apiRequests: [],
      },
      diagnostics: [item],
    };
  }
  const parser = new Parser(source, lex(source));
  try {
    const program = parser.parse();
    return { program, diagnostics: parser.diagnostics };
  } catch (error) {
    if (error instanceof ParseFailure)
      return { program: emptyProgram(source), diagnostics: parser.diagnostics };
    if (error instanceof ScriptError)
      return { program: emptyProgram(source), diagnostics: error.diagnostics };
    throw error;
  }
}

export function locateSource(value: unknown, path: string): void {
  if (!value || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  if (typeof record.from === 'number' && typeof record.to === 'number') record.path = path;
  for (const child of Object.values(record)) {
    if (Array.isArray(child)) for (const item of child) locateSource(item, path);
    else if (child && typeof child === 'object') locateSource(child, path);
  }
}

function parseSourceSet(input: ScriptSourceInput): ParsedScript {
  const sourceSet = normalizeScriptSource(input);
  const files: Record<string, ScriptProgram> = Object.create(null);
  const diagnostics: Diagnostic[] = [];
  for (const [path, text] of Object.entries(sourceSet.files)) {
    const parsed = parseFileResult(text);
    locateSource(parsed.program, path);
    files[path] = parsed.program;
    diagnostics.push(...parsed.diagnostics.map((item) => ({ ...item, path })));
  }
  for (const [path, program] of Object.entries(files)) {
    const exported = (program.modules ?? []).filter((module) => module.exported);
    if (exported.length > 1)
      diagnostics.push(
        diagnostic(
          program.source,
          'module_export',
          'A source file can export exactly one module.',
          exported[1],
        ),
      );
    for (const root of programExpressions(program))
      walkExpression(root, (node) => {
        if (node.kind !== 'import' || getBuiltinModule(node.specifier)) return;
        try {
          const target = resolveScriptImport(sourceSet, path, node.specifier);
          if (files[target]!.modules?.filter((module) => module.exported).length !== 1)
            diagnostics.push(
              diagnostic(
                program.source,
                'module_export',
                `Imported source "${target}" must contain exactly one export module Name { ... }.`,
                node,
              ),
            );
        } catch (error) {
          diagnostics.push(
            diagnostic(
              program.source,
              'module_import',
              error instanceof Error ? error.message : 'Invalid module import.',
              node,
            ),
          );
        }
      });
  }
  const entry = files[sourceSet.entry]!;
  return { program: { ...entry, sourceSet, files: Object.freeze(files) }, diagnostics };
}

export function parseScriptResult(input: ScriptSourceInput): ParsedScript {
  try {
    return parseSourceSet(input);
  } catch (error) {
    if (!(error instanceof ScriptError)) throw error;
    const source = typeof input === 'string' ? input : (input.files?.[input.entry] ?? '');
    return { program: emptyProgram(source), diagnostics: error.diagnostics };
  }
}

/** Retain incomplete syntax for editor queries without rewriting source or compiler diagnostics. */
export function parseScriptForAuthoring(source: string): ParsedScript & {
  /** Original lexer tokens. Embedded string tokens stay separate for lossless formatting. */
  tokens: ScriptToken[];
  embeddedTokens: ScriptToken[];
  /** Interpolation comments for editor queries; excluded from the formatter comment stream. */
  embeddedComments: SourceRange[];
  interpolations: Interpolation[];
  comments: SourceRange[];
  typeRanges: SourceRange[];
  keywordContexts: KeywordContext[];
  triggerRanges: SourceRange[];
} {
  const comments: SourceRange[] = [];
  if (source.length > formulaLimits.chars)
    return {
      ...parseScriptResult(source),
      tokens: [],
      embeddedTokens: [],
      embeddedComments: [],
      interpolations: [],
      comments,
      typeRanges: [],
      keywordContexts: [],
      triggerRanges: [],
    };
  const tokens = lex(source, comments);
  const parser = new Parser(source, tokens, true);
  try {
    return {
      program: parser.parse(),
      diagnostics: parser.diagnostics,
      tokens,
      embeddedTokens: parser.embeddedTokens,
      embeddedComments: parser.embeddedComments,
      interpolations: parser.interpolations,
      comments,
      typeRanges: parser.typeRanges,
      keywordContexts: parser.keywordContexts,
      triggerRanges: parser.triggerRanges,
    };
  } catch (error) {
    if (!(error instanceof ScriptError) && !(error instanceof ParseFailure)) throw error;
    return {
      program: emptyProgram(source),
      diagnostics: error instanceof ScriptError ? error.diagnostics : parser.diagnostics,
      tokens,
      embeddedTokens: parser.embeddedTokens,
      embeddedComments: parser.embeddedComments,
      interpolations: parser.interpolations,
      comments,
      typeRanges: parser.typeRanges,
      keywordContexts: parser.keywordContexts,
      triggerRanges: parser.triggerRanges,
    };
  }
}

function emptyProgram(source: string): ScriptProgram {
  return {
    kind: 'program',
    version: languageVersion,
    source,
    from: 0,
    to: source.length,
    declarations: [],
    body: { kind: 'block', steps: [], from: 0, to: source.length },
    apiRequests: [],
  };
}

export function parseScript(source: ScriptSourceInput): ScriptProgram {
  const parsed = parseScriptResult(source);
  if (parsed.diagnostics.length) throw new ScriptError(parsed.diagnostics);
  return parsed.program;
}

export function scriptTokens(source: string): { text: string; from: number; to: number }[] {
  return lex(source)
    .filter((token) => token.kind !== 'eof' && token.kind !== 'semi')
    .map((token) => ({ text: token.text, from: token.from, to: token.to }));
}
