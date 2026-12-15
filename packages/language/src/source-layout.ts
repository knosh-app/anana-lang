import type { parseScriptForAuthoring, ScriptToken } from './snapshot/ananascript/parser';
import type { Block, Declaration, Expression, ModuleDeclaration, SceneItem, ScriptProgram, SourceRange, Step } from './snapshot/ananascript/types';

type ParsedSource = ReturnType<typeof parseScriptForAuthoring>;
export type FormatOptions = {
  readonly useTabs?: boolean;
  readonly tabWidth?: number;
  readonly blankLineBeforeMarkup?: boolean;
};

type Token = ScriptToken | (SourceRange & { kind: 'comment'; text: string });
type Doc = string | Doc[] | { kind: 'line'; flat: string } | { kind: 'hard' }
  | { kind: 'indent' | 'group'; body: Doc }
  | { kind: 'choice'; preferred: Doc; expanded: Doc };
const line: Doc = { kind: 'line', flat: ' ' };
const soft: Doc = { kind: 'line', flat: '' };
const hard: Doc = { kind: 'hard' };
const indent = (body: Doc): Doc => ({ kind: 'indent', body });
const group = (body: Doc): Doc => ({ kind: 'group', body });
// A soft target for containers, never a limit on literal or comment content.
const width = 120;

interface Piece {
  first: Token;
  last: Token;
  doc: Doc;
}
type SyntaxNode = ScriptProgram | ModuleDeclaration | Declaration | SceneItem | Expression | Block | Step;

/** Layout is derived from the parser's spans. Tokens remain the source of spelling. */
export function layoutSource(
  source: string,
  parsed: ParsedSource,
  eol: string,
  options: Required<FormatOptions> = { useTabs: false, tabWidth: 2, blankLineBeforeMarkup: false },
): string {
  return new SourceLayout(source, parsed, options.blankLineBeforeMarkup).print(eol, options);
}

class SourceLayout {
  private readonly tokens: Token[];
  private readonly multilineContainers = new Map<number, boolean>();
  private readonly boundaries = new Map<number, number>();
  private readonly markupSeparators = new Set<number>();
  private readonly types: SourceRange[];
  private readonly tight = new Set<number>();
  private readonly wordOperators = new Set<number>();
  private readonly leadingDots = new Set<number>();
  private readonly indexes = new Set<number>();
  private readonly continuedBodies = new Set<number>();
  private readonly markupCallbacks = new Set<number>();
  private readonly hangingCallbacks = new Set<number>();
  private readonly compactConditionals = new Map<number, number>();
  private readonly conditionalBranches = new Set<number>();
  private readonly elseIfContinuations = new Set<number>();
  private readonly bindingDelimiters = new Set<number>();
  private readonly loopCommas = new Set<number>();
  private readonly modifierLists = new Map<number, number>();
  private index = 0;

  constructor(private readonly source: string, parsed: ParsedSource, private readonly blankLineBeforeMarkup: boolean) {
    this.tokens = [
      ...parsed.tokens.filter((token) => token.kind !== 'eof'),
      ...parsed.comments.map((range): Token => {
        let text = source.slice(range.from, range.to);
        if (text.startsWith('//') && text.endsWith('\r')) text = text.slice(0, -1);
        return { ...range, kind: 'comment', text };
      }),
    ].sort((a, b) => a.from - b.from);
    this.types = parsed.typeRanges;
    this.collect(parsed.program);
  }

  print(eol: string, options: Required<FormatOptions>): string {
    const { doc } = this.sequence();
    return render(doc, eol, options) + eol;
  }

  private collect(value: unknown, parentKind?: string): void {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) this.collect(item, parentKind);
      return;
    }
    const node = value as SyntaxNode;
    const kind = node.kind;
    if (node.kind === 'program' || node.kind === 'module') {
      const items = [...node.declarations, ...(node.modules ?? []), ...node.body.steps];
      items.sort((a, b) => a.from - b.from);
      this.statements(items, true);
    }
    if (node.kind === 'scene') this.statements(node.items, true);
    if (node.kind === 'block' && parentKind !== 'program' && parentKind !== 'module') {
      this.statements(node.steps, false);
      if (parentKind === 'view' && this.blankLineBeforeMarkup) this.separateViewMarkup(node.steps);
      const force = node.steps.length > 1 || this.multiline(node);
      this.multilineContainers.set(node.to, force);
    }
    if (node.kind === 'thing' && node.fields[0]?.name !== '*alias') {
      this.multilineContainers.set(node.to, node.fields.length > 1 || this.multiline(node));
    }
    if (node.kind === 'object' || node.kind === 'array') this.multilineContainers.set(node.to, this.multiline(node));
    if (node.kind === 'unary' && node.operator !== 'not') this.tight.add(node.from);
    if (node.kind === 'binary' && ['and', 'or'].includes(node.operator)) {
      const operator = this.tokens.find((token) => token.from >= node.left.to && token.to <= node.right.from && token.text === node.operator);
      if (operator) this.wordOperators.add(operator.to);
    }
    if (node.kind === 'variable' && node.name === '.') {
      this.leadingDots.add(node.from);
      if (parentKind === 'member') this.tight.add(node.from);
    }
    if (node.kind === 'bind' && node.bindings) {
      const open = this.tokens.find((token) => token.from >= node.from && token.to <= node.value.from && token.text === '{');
      if (open) this.bindingDelimiters.add(open.from);
    }
    if (node.kind === 'for' && node.names.length > 1) {
      const comma = this.tokens.find((token) => token.from >= node.from && token.to <= node.collection.from && token.text === ',');
      if (comma) this.loopCommas.add(comma.from);
    }
    if ((node.kind === 'load' || node.kind === 'state') && node.modifiers.length > 1) {
      this.modifierLists.set(node.modifiers[0]!.from, node.modifiers.at(-1)!.to);
    }
    if (node.kind === 'member' && node.property) {
      const open = this.tokens.find((token) => token.text === '[' && token.from >= node.object.to && token.to <= node.key.from);
      if (open) this.indexes.add(open.from);
    }
    if (node.kind === 'lambda' && node.body.kind === 'element') this.continuedBodies.add(node.body.from);
    if (node.kind === 'if' && !this.multiline(node)) this.compactConditional(node);
    if (node.kind === 'call') {
      const args = node.method ? node.args.slice(1) : node.args;
      if (args.length === 1 && args[0]?.value.kind === 'lambda' && args[0].value.body.kind === 'element') {
        this.markupCallbacks.add(node.to);
      }
      const last = args.at(-1)?.value;
      // Keep an authored one-line call head when only its final callback body wraps.
      if (last?.kind === 'lambda' && last.body.kind === 'block' && this.multiline(last.body)
        && !this.multiline({ from: node.from, to: last.body.from })) {
        this.hangingCallbacks.add(node.to);
      }
    }
    if (node.kind === 'element' && node.tag === null && node.tagRange.from === node.tagRange.to) {
      for (const child of node.children.slice(1)) this.boundaries.set(child.from, 1);
    }
    for (const [key, child] of Object.entries(node)) {
      if (['source', 'sourceSet', 'files'].includes(key)) continue;
      this.collect(child, kind ?? parentKind);
    }
    if (kind === 'module' || kind === 'scene') this.multilineContainers.set(node.to, true);
  }

  private compactConditional(node: Extract<Expression, { kind: 'if' }>): void {
    if (this.elseIfContinuations.has(node.from)) return;
    // Branches that were authored together share one layout decision. Authored
    // multiline/mixed branches keep their independent layout instead.
    const first = this.tokens.find((token) => token.from >= node.from && token.to <= node.condition.from && token.text === 'if');
    if (!first) return;
    let branch = node;
    while (branch.no?.kind === 'if') {
      this.conditionalBranches.add(branch.yes.to);
      this.elseIfContinuations.add(branch.no.from);
      branch = branch.no;
    }
    this.conditionalBranches.add(branch.yes.to);
    if (branch.no) this.conditionalBranches.add(branch.no.to);
    this.compactConditionals.set(first.from, branch.no?.to ?? branch.yes.to);
  }

  private statements(items: (SourceRange & { kind: string })[], outer: boolean): void {
    for (let index = 1; index < items.length; index++) {
      const previous = items[index - 1]!;
      const current = items[index]!;
      const pairedBindings = previous.kind === 'bind' && current.kind === 'bind';
      const pairedState = ['state', 'load'].includes(previous.kind) && ['state', 'load'].includes(current.kind);
      let lines = 1;
      if (outer && !pairedBindings && !pairedState) lines = 2;
      if (/\n\s*\n/.test(this.source.slice(previous.to, current.from))) lines = 2;
      this.boundaries.set(current.from, lines);
    }
  }

  private separateViewMarkup(steps: Step[]): void {
    const index = steps.findIndex((step) => step.kind === 'expression' && step.value.kind === 'element');
    const previous = steps[index - 1];
    const markup = steps[index];
    if (!previous || !markup) return;
    // Keep trailing comments with code and standalone leading comments with markup.
    const comments = this.tokens.filter((token) => token.kind === 'comment'
      && token.from >= previous.to && token.to <= markup.from);
    let end = previous.to;
    let separator = markup.from;
    for (const comment of comments) {
      const gap = this.source.slice(end, comment.from);
      if (/\n\s*\n/.test(gap)) return;
      if (separator === markup.from && /[\r\n]/.test(gap)) separator = comment.from;
      end = comment.to;
    }
    if (/\n\s*\n/.test(this.source.slice(end, markup.from))) return;
    this.markupSeparators.add(separator);
  }

  private multiline(range: SourceRange): boolean {
    return /[\r\n]/.test(this.source.slice(range.from, range.to));
  }

  private inType(token: Token): boolean {
    return this.types.some((range) => range.from <= token.from && token.to <= range.to);
  }

  private sequence(close?: string, end = Infinity, previous?: Piece): { doc: Doc; last?: Token } {
    const docs: Doc[] = [];
    let separated = false;
    while (this.index < this.tokens.length) {
      const token = this.tokens[this.index]!;
      if (token.text === close || token.from >= end) break;
      // Newlines inside () and [] do not replace authored field separators.
      // Only discard the lexer's synthetic semicolon at a newline source span.
      if (token.kind === 'semi' && this.source.slice(token.from, token.to) !== ';') {
        this.index++;
        separated = true;
        continue;
      }
      const piece = this.piece();
      if (this.continuedBodies.has(piece.first.from)) docs.push(indent([hard, piece.doc]));
      else {
        if (previous) docs.push(this.gap(previous, piece, separated));
        docs.push(piece.doc);
      }
      previous = piece;
      separated = false;
    }
    return { doc: docs, last: previous?.last };
  }

  private piece(embedded = false): Piece {
    const first = this.tokens[this.index++]!;
    const conditionalEnd = this.compactConditionals.get(first.from);
    if (conditionalEnd !== undefined) {
      const previous = { first, last: first, doc: first.text };
      const { doc: body } = this.sequence(undefined, conditionalEnd, previous);
      return { first, last: this.tokens[this.index - 1]!, doc: group([first.text, body]) };
    }
    const modifierEnd = this.modifierLists.get(first.from);
    if (modifierEnd !== undefined) {
      const previous = { first, last: first, doc: first.text };
      const { doc: body, last } = this.sequence(undefined, modifierEnd, previous);
      return { first, last: last!, doc: group([first.text, indent(body)]) };
    }
    if (first.kind === 'markup_open') return this.element(first);
    if (['(', '[', '{'].includes(first.text) || (first.text === '<' && this.inType(first))) {
      return this.delimited(first, embedded);
    }
    return { first, last: first, doc: first.text };
  }

  private delimited(first: Token, embedded: boolean): Piece {
    const close = ({ '(': ')', '[': ']', '{': '}', '<': '>' } as Record<string, string>)[first.text]!;
    const { doc: content, last: contentLast } = this.sequence(close);
    const last = this.tokens[this.index++]!;
    const empty = Array.isArray(content) && content.length === 0;
    if (empty) return { first, last, doc: first.text + last.text };
    const trailingLineComment = contentLast?.kind === 'comment' && contentLast.text.startsWith('//');
    if (embedded && !trailingLineComment) return { first, last, doc: [first.text, content, last.text] };
    if (first.text === '(' && this.markupCallbacks.has(last.to)) {
      return { first, last, doc: [first.text, content, hard, last.text] };
    }
    const spaced = first.text === '{';
    let edge: Doc = soft;
    if (spaced) edge = line;
    if (this.multilineContainers.get(last.to) || trailingLineComment) edge = hard;
    let closingEdge = edge;
    // Generic and binding closers do not suppress the lexer's newline separators.
    if (first.text === '<') closingEdge = '';
    if (this.bindingDelimiters.has(first.from) && contentLast?.text !== ',') closingEdge = ' ';
    if (trailingLineComment) closingEdge = hard;
    const body: Doc = [first.text, indent([edge, content]), closingEdge, last.text];
    if (this.conditionalBranches.has(last.to)) return { first, last, doc: body };
    let doc = group(body);
    if (first.text === '(' && this.hangingCallbacks.has(last.to)) {
      doc = { kind: 'choice', preferred: [first.text, content, closingEdge, last.text], expanded: doc };
    }
    return { first, last, doc };
  }

  private gap(previous: Piece, next: Piece, separated: boolean): Doc {
    const left = previous.last;
    const right = next.first;
    if (this.markupSeparators.has(right.from)) return [hard, hard];
    const sourceGap = this.source.slice(left.to, right.from);
    const blankLine = /\n\s*\n/.test(sourceGap);
    if (left.kind === 'comment' && (left.text.startsWith('//') || /[\r\n]/.test(sourceGap))) {
      if (blankLine) return [hard, hard];
      return hard;
    }
    if (right.kind === 'comment') {
      if (blankLine) return [hard, hard];
      if (/[\r\n]/.test(sourceGap)) return hard;
      return ' ';
    }
    const boundary = this.boundaries.get(right.from);
    if (boundary) return Array.from({ length: boundary }, () => hard);
    if (right.text === ';') return '';
    if (this.loopCommas.has(left.from)) return ' ';
    if (left.text === ',' || left.text === ';') return line;
    if (separated) return hard;
    if (left.text === 'not' || this.wordOperators.has(left.to)) return ' ';
    if (right.text === '.' && this.leadingDots.has(right.from)) return ' ';
    if ([',', ':', ')', ']', '}', '.', '?.', '?'].includes(right.text)) return '';
    if (this.leadingDots.has(left.from) && !this.tight.has(left.from)) return ' ';
    if (['.', '?.', '@'].includes(left.text) || this.tight.has(left.from)) return '';
    if (right.text === '(' && ['if', 'return', 'fail', 'for', 'in', 'repeat', 'async', 'wait'].includes(left.text)) return ' ';
    if (right.text === '(' && (left.kind === 'ident' || [')', ']'].includes(left.text))) return '';
    if (right.text === '[' && this.indexes.has(right.from)) return '';
    if ((right.text === '<' || left.text === '<' || right.text === '>') && this.inType(right) && this.inType(left)) return '';
    return ' ';
  }

  private element(first: Token): Piece {
    const head: Doc[] = [first.text];
    // The lexer already distinguishes tag heads, child text and embedded expressions.
    while (this.index < this.tokens.length) {
      const token = this.tokens[this.index]!;
      if (token.text === '>' || token.text === '/>') break;
      if (token.kind === 'ident' && head.length > 1 && this.tokens[this.index - 1]?.text !== '.' && this.tokens[this.index - 1]?.text !== ':') {
        head.push(line);
      }
      const part = this.piece(token.text === '{');
      head.push(part.doc);
    }
    const end = this.tokens[this.index++]!;
    const wrapped = this.multiline({ from: first.from, to: end.to });
    const attributes = head.slice(1).map((part) => {
      if (part === line && wrapped) return hard;
      return part;
    });
    let closeLine: Doc = line;
    if (wrapped) closeLine = hard;
    if (end.text === '/>') return { first, last: end, doc: group([head[0]!, indent(attributes), closeLine, '/>']) };
    const children: Piece[] = [];
    let mixed = false;
    while (this.index < this.tokens.length && this.tokens[this.index]!.kind !== 'markup_close') {
      const token = this.tokens[this.index]!;
      if (token.kind === 'markup_text') {
        this.index++;
        if (/[^\s]/.test(token.text) || !/[\r\n]/.test(token.text)) {
          mixed = true;
          children.push({ first: token, last: token, doc: token.text });
        }
      } else {
        const child = this.piece(token.text === '{');
        children.push(child);
      }
    }
    const closing: string[] = [];
    let last = end;
    while (this.index < this.tokens.length) {
      last = this.tokens[this.index++]!;
      closing.push(last.text);
      if (last.kind === 'markup_end') break;
    }
    let openingEdge: Doc = soft;
    if (wrapped) openingEdge = hard;
    const opening = group([head[0]!, indent(attributes), openingEdge, '>']);
    const onlyChild = children.length === 1 ? children[0] : undefined;
    if (onlyChild?.first.kind === 'markup_text') {
      const text = this.multilineText(onlyChild.first.text);
      if (text) return { first, last, doc: [opening, indent([hard, text]), hard, closing.join('')] };
    }
    if (mixed || !children.length) return { first, last, doc: [opening, children.map((child) => child.doc), closing.join('')] };
    return { first, last, doc: [opening, indent(children.map((child) => [hard, child.doc])), hard, closing.join('')] };
  }

  private multilineText(raw: string): Doc | undefined {
    const lines = raw.split(/\r\n?|\n/);
    if (lines.length < 2) return;
    // markupWhitespace discards indentation after a newline and trailing spaces
    // before one. The first/last inline spaces remain part of the text value.
    const first = lines[0]!;
    const last = lines.at(-1)!;
    if (/^[ \t]+[^ \t]/.test(first) || /[^ \t][ \t]+$/.test(last)) return;
    const text = lines.map((value) => value.replace(/^[ \t]+|[ \t]+$/g, ''));
    while (text[0] === '') text.shift();
    while (text.at(-1) === '') text.pop();
    return text.flatMap((value, index) => index ? [hard, value] : [value]);
  }
}

/** Small bounded layout algebra: groups fit on one line or break at their own soft lines. */
function render(doc: Doc, eol: string, options: Required<FormatOptions>): string {
  const { tabWidth, useTabs } = options;
  const indentUnit = useTabs ? '\t' : ' '.repeat(tabWidth);
  const columnAfter = (text: string, start = 0): number => {
    let position = start;
    for (const character of text) {
      if (character === '\n' || character === '\r') position = 0;
      else if (character === '\t') position += tabWidth - position % tabWidth;
      else position++;
    }
    return position;
  };
  let output = '';
  let column = 0;
  let pendingIndent = 0;
  const lengths = new Map<Doc, number>();
  const length = (part: Doc): number => {
    const known = lengths.get(part);
    if (known !== undefined) return known;
    let result: number;
    if (typeof part === 'string') result = /[\r\n]/.test(part) ? Infinity : columnAfter(part);
    else if (Array.isArray(part)) result = part.reduce((total, child) => total + length(child), 0);
    else if (part.kind === 'hard') result = Infinity;
    else if (part.kind === 'line') result = part.flat.length;
    else if (part.kind === 'choice') result = length(part.preferred);
    else result = length(part.body);
    lengths.set(part, result);
    return result;
  };
  const firstLine = (part: Doc, flat: boolean): { size: number; breaks: boolean } => {
    if (typeof part === 'string') {
      const newline = part.search(/[\r\n]/);
      if (newline < 0) return { size: columnAfter(part), breaks: false };
      return { size: columnAfter(part.slice(0, newline)), breaks: true };
    }
    if (Array.isArray(part)) {
      let total = 0;
      for (const child of part) {
        const prefix = firstLine(child, flat);
        total += prefix.size;
        if (prefix.breaks) return { size: total, breaks: true };
      }
      return { size: total, breaks: false };
    }
    if (part.kind === 'hard' || (part.kind === 'line' && !flat)) return { size: 0, breaks: true };
    if (part.kind === 'line') return { size: part.flat.length, breaks: false };
    if (part.kind === 'choice') return firstLine(part.preferred, true);
    if (part.kind === 'group') return firstLine(part.body, true);
    return firstLine(part.body, flat);
  };
  const write = (part: Doc, depth: number, flat: boolean, tail = 0): void => {
    if (typeof part === 'string') {
      if (!part) return;
      if (pendingIndent) {
        output += indentUnit.repeat(pendingIndent);
        column += pendingIndent * tabWidth;
        pendingIndent = 0;
      }
      output += part;
      column = columnAfter(part, column);
    } else if (Array.isArray(part)) {
      const tails: number[] = [];
      let remaining = tail;
      for (let index = part.length - 1; index >= 0; index--) {
        tails[index] = remaining;
        const prefix = firstLine(part[index]!, flat);
        if (prefix.breaks) remaining = 0;
        remaining += prefix.size;
      }
      for (let index = 0; index < part.length; index++) {
        write(part[index]!, depth, flat, tails[index]);
      }
    } else if (part.kind === 'choice') {
      const head = firstLine(part.preferred, true);
      const fits = head.size <= width - column - pendingIndent * tabWidth;
      if (fits) write(part.preferred, depth, true, tail);
      else write(part.expanded, depth, false, tail);
    } else if (part.kind === 'indent') write(part.body, depth + 1, flat, tail);
    else if (part.kind === 'group') write(part.body, depth, length(part.body) + tail <= width - column - pendingIndent * tabWidth, tail);
    else if (part.kind === 'line' && flat) write(part.flat, depth, flat);
    else { output += eol; column = 0; pendingIndent = depth; }
  };
  write(doc, 0, false);
  return output;
}
