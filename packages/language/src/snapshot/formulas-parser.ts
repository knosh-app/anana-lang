import { formulaFunction } from './formulas-functions';
import { formulaAPIRequest, formulaJSONRequest, type FormulaAPIRequest } from './formulas-api';
import { quotedEnd, referenceAt, skipFormulaTrivia } from './formulas-references';
import { assertFormulaKey } from './formulas-values';
import {
  FormulaError,
  formulaLimits,
  type FormulaReference,
  type FormulaScalar,
} from './formulas-types';

export type FormulaNode = { from: number } & (
  | { kind: 'literal'; value: FormulaScalar }
  | { kind: 'reference'; reference: FormulaReference }
  | { kind: 'variable'; name: string }
  | { kind: 'array'; items: FormulaNode[] }
  | { kind: 'object'; entries: { key: string; value: FormulaNode }[] }
  | { kind: 'member'; object: FormulaNode; key: FormulaNode; property?: boolean }
  | { kind: 'unary'; operator: string; value: FormulaNode }
  | { kind: 'binary'; operator: string; left: FormulaNode; right: FormulaNode }
  | {
      kind: 'call';
      name: string;
      args: FormulaNode[];
      request?: FormulaAPIRequest;
      method?: boolean;
    }
);

type Token = { from: number; to: number } & (
  | { kind: 'literal'; value: FormulaScalar }
  | { kind: 'reference'; reference: FormulaReference }
  | { kind: 'identifier' | 'symbol' | 'eof'; text: string }
);

const escapes = new Map([
  ['"', '"'],
  ["'", "'"],
  ['\\', '\\'],
  ['/', '/'],
  ['b', '\b'],
  ['f', '\f'],
  ['n', '\n'],
  ['r', '\r'],
  ['t', '\t'],
]);
const keywords = new Map<string, FormulaScalar>([
  ['true', true],
  ['false', false],
  ['null', null],
]);
const operators = new Map([
  ['&&', 'and'],
  ['||', 'or'],
  ['!', 'not'],
]);
const precedence = new Map([
  ['or', 1],
  ['and', 2],
  ['==', 3],
  ['!=', 3],
  ['===', 3],
  ['!==', 3],
  ['<', 4],
  ['<=', 4],
  ['>', 4],
  ['>=', 4],
  ['+', 5],
  ['-', 5],
  ['*', 6],
  ['/', 6],
  ['%', 6],
  ['^', 7],
  ['**', 7],
]);

const forbiddenVariables = new Set([
  'globalThis',
  'window',
  'document',
  'process',
  'Math',
  'Object',
  'Array',
  'Function',
  'Date',
  'JSON',
  'Reflect',
  'Proxy',
  'eval',
  'require',
  'import',
  'this',
  'new',
  '__proto__',
  'prototype',
  'constructor',
  'undefined',
]);

function stringValue(source: string, from: number, to: number): string {
  let value = '';
  for (let index = from + 1; index < to - 1; index++) {
    const char = source[index]!;
    if (char.charCodeAt(0) < 32)
      throw new FormulaError('Use an escape for control characters in text.', index);
    if (char !== '\\') {
      value += char;
      continue;
    }
    const escape = source[++index]!;
    if (escape === 'u') {
      const hex = source.slice(index + 1, index + 5);
      if (!/^[\da-fA-F]{4}$/.test(hex))
        throw new FormulaError('Use four hexadecimal digits after \\u.', index);
      value += String.fromCharCode(parseInt(hex, 16));
      index += 4;
    } else {
      const decoded = escapes.get(escape);
      if (decoded === undefined)
        throw new FormulaError(`Unsupported text escape \\${escape}.`, index - 1);
      value += decoded;
    }
  }
  return value;
}

function tokenAt(source: string, from: number): Token {
  const rest = source.slice(from);
  if (!rest) return { kind: 'eof', text: '', from, to: from };
  if (rest[0] === '$') {
    const reference = referenceAt(source, from);
    if (!reference)
      throw new FormulaError('Use $workspace.page.field or $workspace.page["Field name"].', from);
    return { kind: 'reference', reference, from, to: reference.to };
  }
  if (rest[0] === '"' || rest[0] === "'") {
    const to = quotedEnd(source, from);
    if (to < 0) throw new FormulaError('Close this text with a matching quote.', from);
    return { kind: 'literal', value: stringValue(source, from, to), from, to };
  }
  const number = /^(?:\d+(?:\.(?![A-Za-z_])\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(rest)?.[0];
  if (number) {
    const value = Number(number);
    if (!Number.isFinite(value))
      throw new FormulaError('Use a finite number with a smaller exponent.', from);
    return { kind: 'literal', value, from, to: from + number.length };
  }
  return wordOrSymbol(rest, from);
}

function wordOrSymbol(rest: string, from: number): Token {
  const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest)?.[0];
  if (word) {
    const to = from + word.length;
    if (keywords.has(word)) return { kind: 'literal', value: keywords.get(word)!, from, to };
    return {
      kind: ['and', 'or', 'not'].includes(word) ? 'symbol' : 'identifier',
      text: word,
      from,
      to,
    };
  }
  const symbol = /^(?:===|!==|==|!=|<=|>=|&&|\|\||\*\*|[+\-*/%^<>()\[\]{},!?.:])/.exec(rest)?.[0];
  if (!symbol)
    throw new FormulaError(
      `Unexpected character "${rest[0]}". Use formula operators and supported functions.`,
      from,
    );
  return { kind: 'symbol', text: operators.get(symbol) ?? symbol, from, to: from + symbol.length };
}

class FormulaParser {
  private current: Token;
  private nodes = 0;
  private depths = new WeakMap<FormulaNode, number>();
  readonly apiRequests = new Map<string, FormulaAPIRequest>();

  constructor(private source: string) {
    this.current = this.next(0);
  }

  private next(from: number): Token {
    return tokenAt(this.source, skipFormulaTrivia(this.source, from));
  }

  private take(): Token {
    const token = this.current;
    this.current = this.next(token.to);
    return token;
  }

  private is(text: string): boolean {
    return this.current.kind === 'symbol' && this.current.text === text;
  }

  private expect(text: string) {
    if (!this.is(text)) throw new FormulaError(`Expected "${text}".`, this.current.from);
    this.take();
  }

  private node(node: FormulaNode, children: FormulaNode[] = []): FormulaNode {
    const depth = 1 + Math.max(0, ...children.map((child) => this.depths.get(child) ?? 0));
    if (++this.nodes > formulaLimits.nodes)
      throw new FormulaError('Formula is too complex. Use fewer expression nodes.', node.from);
    if (depth > formulaLimits.depth)
      throw new FormulaError('Formula exceeds the maximum expression depth.', node.from);
    this.depths.set(node, depth);
    return node;
  }

  expression(minimum = 0, depth = 0): FormulaNode {
    if (depth >= formulaLimits.depth)
      throw new FormulaError('Formula is nested too deeply.', this.current.from);
    let left = this.postfix(this.prefix(depth), depth);
    while (this.current.kind === 'symbol') {
      const rank = precedence.get(this.current.text);
      if (rank === undefined || rank < minimum) break;
      const operator = this.current.text;
      const from = this.take().from;
      const right = this.expression(
        operator === '^' || operator === '**' ? rank : rank + 1,
        depth + 1,
      );
      left = this.node({ kind: 'binary', operator, left, right, from }, [left, right]);
    }
    if (minimum === 0 && this.is('?')) {
      const from = this.take().from;
      const yes = this.expression(0, depth + 1);
      this.expect(':');
      const no = this.expression(0, depth + 1);
      return this.call('if', [left, yes, no], from);
    }
    return left;
  }

  private prefix(depth: number): FormulaNode {
    if (this.is('.')) return this.leadingField(depth);
    const token = this.take();
    if (token.kind === 'literal')
      return this.node({ kind: 'literal', value: token.value, from: token.from });
    if (token.kind === 'reference')
      return this.node({ kind: 'reference', reference: token.reference, from: token.from });
    if (
      token.kind === 'identifier' ||
      (token.kind === 'symbol' && ['and', 'or', 'not'].includes(token.text) && this.is('('))
    ) {
      if (this.is('(')) {
        this.take();
        return this.call(token.text, this.items(')', depth + 1), token.from);
      }
      if (forbiddenVariables.has(token.text))
        throw new FormulaError(`"${token.text}" is not a formula variable.`, token.from);
      return this.node({ kind: 'variable', name: token.text, from: token.from });
    }
    if (token.kind === 'symbol') return this.symbol(token.text, token.from, depth);
    throw new FormulaError('Enter a value, reference or function.', token.from);
  }

  private call(name: string, args: FormulaNode[], from: number, method = false): FormulaNode {
    assertFormulaKey(name);
    formulaFunction(name, args.length, from);
    if (name === 'api' || name === 'json') {
      if (method)
        throw new FormulaError(
          `Use ${name}() with literal arguments, not a method receiver.`,
          from,
        );
      return this.api(name, args, from);
    }
    if (name === 'let' || name === 'lets') this.bindings(args, from);
    return this.node({ kind: 'call', name, args, from, ...(method ? { method: true } : {}) }, args);
  }

  private bindings(args: FormulaNode[], from: number) {
    if (args.length < 3 || args.length % 2 !== 1)
      throw new FormulaError('Use variable/value pairs followed by one final expression.', from);
    for (let index = 0; index < args.length - 1; index += 2) {
      const binding = args[index]!;
      if (binding.kind !== 'variable' || forbiddenVariables.has(binding.name))
        throw new FormulaError(
          'A binding needs a variable name, not text or an expression.',
          binding.from,
        );
    }
  }

  /** A dot where a value is expected reads the current row: `.price`, `.["Due date"]`, or `.` for the item. */
  private leadingField(depth: number): FormulaNode {
    const dot = this.take();
    const row = this.node({ kind: 'variable', name: '.', from: dot.from });
    if (this.is('[')) {
      this.take();
      const key = this.expression(0, depth + 1);
      this.expect(']');
      return this.node({ kind: 'member', object: row, key, property: true, from: dot.from }, [row, key]);
    }
    if (this.current.kind === 'identifier') {
      const member = this.take();
      if (member.kind !== 'identifier') return row;
      if (this.is('(')) {
        this.take();
        return this.call(member.text, [row, ...this.items(')', depth + 1)], dot.from, true);
      }
      const key = this.node({ kind: 'literal', value: member.text, from: member.from });
      return this.node({ kind: 'member', object: row, key, from: dot.from }, [row, key]);
    }
    return row;
  }

  private postfix(value: FormulaNode, depth: number): FormulaNode {
    while (this.is('.') || this.is('[')) {
      const bracket = this.is('[');
      const from = this.take().from;
      if (bracket) {
        const key = this.expression(0, depth + 1);
        this.expect(']');
        if (key.kind === 'literal' && typeof key.value === 'string') assertFormulaKey(key.value);
        value = this.node({ kind: 'member', object: value, key, property: true, from }, [
          value,
          key,
        ]);
      } else {
        const member = this.take();
        if (member.kind !== 'identifier' && member.kind !== 'symbol')
          throw new FormulaError('Use a property or registered method name after the dot.', from);
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(member.text))
          throw new FormulaError('Expected a property or method name.', member.from);
        assertFormulaKey(member.text);
        if (this.is('(')) {
          this.take();
          value = this.call(member.text, [value, ...this.items(')', depth + 1)], member.from, true);
        } else {
          const key = this.node({ kind: 'literal', value: member.text, from: member.from });
          value = this.node({ kind: 'member', object: value, key, from }, [value, key]);
        }
      }
    }
    return value;
  }

  private api(name: string, args: FormulaNode[], from: number): FormulaNode {
    const url = this.apiLiteral(args[0]!, name === 'json' ? 'JSON input' : 'URL');
    const query = args[1] ? this.apiLiteral(args[1], 'jq selector') : '.';
    const request =
      name === 'json' ? formulaJSONRequest(url, query, from) : formulaAPIRequest(url, query, from);
    this.apiRequests.set(request.key, request);
    if (
      [...this.apiRequests.values()].filter((input) => input.json === undefined).length >
      formulaLimits.apiRequests
    )
      throw new FormulaError('A formula supports at most four distinct API inputs.', from);
    if (this.apiRequests.size > formulaLimits.constantInputs)
      throw new FormulaError(
        'A formula supports at most eight distinct constant data inputs.',
        from,
      );
    return this.node({ kind: 'call', name, args, request, from }, args);
  }

  private apiLiteral(node: FormulaNode, name: string): string {
    if (node.kind !== 'literal' || typeof node.value !== 'string')
      throw new FormulaError(
        `The API ${name} must be literal text in quotes, not a computed value or workspace reference.`,
        node.from,
      );
    return node.value;
  }

  private symbol(text: string, from: number, depth: number): FormulaNode {
    if (text === '(') {
      const value = this.expression(0, depth + 1);
      this.expect(')');
      return value;
    }
    if (text === '[') {
      const items = this.items(']', depth + 1);
      return this.node({ kind: 'array', items, from }, items);
    }
    if (text === '{') return this.object(from, depth + 1);
    if (text === '-' || text === '+' || text === 'not') {
      const value = this.expression(7, depth + 1);
      return this.node({ kind: 'unary', operator: text, value, from }, [value]);
    }
    throw new FormulaError('Expected a value, reference or function.', from);
  }

  private object(from: number, depth: number): FormulaNode {
    const entries: { key: string; value: FormulaNode }[] = [];
    while (!this.is('}')) {
      const token = this.take();
      const bare = this.source.slice(token.from, token.to);
      const key =
        token.kind === 'literal' && typeof token.value === 'string'
          ? token.value
          : /^[A-Za-z_][A-Za-z0-9_]*$/.test(bare)
            ? bare
            : undefined;
      if (key === undefined)
        throw new FormulaError('Object keys must be text or identifiers.', token.from);
      this.expect(':');
      entries.push({ key, value: this.expression(0, depth) });
      if (!this.is(',')) break;
      this.take();
    }
    this.expect('}');
    return this.node(
      { kind: 'object', entries, from },
      entries.map((entry) => entry.value),
    );
  }

  private items(close: string, depth: number): FormulaNode[] {
    const items: FormulaNode[] = [];
    if (!this.is(close)) {
      do {
        items.push(this.expression(0, depth));
        if (!this.is(',')) break;
        this.take();
      } while (true);
    }
    this.expect(close);
    return items;
  }

  parse(): FormulaNode {
    const expression = this.expression();
    if (this.current.kind !== 'eof')
      throw new FormulaError(
        'Unexpected input. Use formula operators and registered methods; assignments and arbitrary calls are not supported.',
        this.current.from,
      );
    return expression;
  }
}

function formulaParser(source: string): FormulaParser {
  if (source.length > formulaLimits.chars)
    throw new FormulaError(
      `A formula supports at most ${formulaLimits.chars.toLocaleString()} characters.`,
      formulaLimits.chars,
    );
  if (!source.trim()) throw new FormulaError('Enter a formula.', 0);
  return new FormulaParser(source);
}

export function parseFormula(source: string): FormulaNode {
  return formulaParser(source).parse();
}

/** Collect every literal dependency before evaluating any workspace values or lazy branches. */
export function formulaAPIRequests(source: string): FormulaAPIRequest[] {
  const parser = formulaParser(source);
  parser.parse();
  return [...parser.apiRequests.values()];
}
