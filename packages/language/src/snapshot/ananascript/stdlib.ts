import { standardRegexFunctions } from '../formulas-standard-regex';
import { FormulaError } from '../formulas-types';
import { ScriptControlError, ScriptFailure } from './errors';
import type { ScriptValue } from './types';
import {
  binary,
  construct,
  copyValue,
  field,
  record,
  roundMoney,
  ScriptBudget,
  tag,
  unary,
  unit,
} from './values';

type Implementation = (args: ScriptValue[], budget: ScriptBudget) => ScriptValue;
const numberTags = new Set(['Number', 'Integer', 'Decimal']);

function text(value: ScriptValue, budget: ScriptBudget): string {
  if (typeof value !== 'string') throw new FormulaError('Expected Text.');
  return budget.text(value);
}

function numeric(value: ScriptValue, budget: ScriptBudget): ScriptValue {
  if (tag(value) === 'Money') return construct('Money', [value], budget);
  if (typeof value === 'number' || numberTags.has(tag(value) ?? ''))
    return construct('Number', [value], budget);
  throw new FormulaError('Expected Number or Money. Convert text explicitly before arithmetic.');
}

function constant(value: ScriptValue, amount: number, budget: ScriptBudget): ScriptValue {
  const kind = tag(value) === 'Money' ? 'Money' : 'Number';
  return construct(kind, [amount], budget);
}

function sameKind(left: ScriptValue, right: ScriptValue): void {
  if (tag(left) !== tag(right))
    throw new FormulaError('Use only Numbers or only Money in this operation.');
}

function aggregate(
  name: 'sum' | 'min' | 'max',
  values: ScriptValue,
  budget: ScriptBudget,
): ScriptValue {
  if (!Array.isArray(values)) throw new FormulaError(`${name} needs a list of Numbers or Money.`);
  budget.list(values.length);
  if (!values.length) {
    if (name !== 'sum') throw new FormulaError(`${name} needs a non-empty list.`);
    return construct('Number', [0], budget);
  }
  let result = numeric(values[0]!, budget);
  for (const item of values.slice(1)) {
    const next = numeric(item, budget);
    sameKind(result, next);
    if (name === 'sum') result = binary('+', result, next, budget);
    else {
      const operator = name === 'min' ? '<' : '>';
      if (binary(operator, next, result, budget) === true) result = next;
    }
  }
  return result;
}

function absolute(value: ScriptValue, budget: ScriptBudget): ScriptValue {
  const zero = constant(value, 0, budget);
  if (binary('<', value, zero, budget) === true) return unary('-', value, budget);
  return value;
}

function rounding(
  mode: 'round' | 'floor' | 'ceil',
  value: ScriptValue,
  budget: ScriptBudget,
): ScriptValue {
  if (mode === 'round' && tag(value) === 'Money') return roundMoney(value);
  const one = constant(value, 1, budget);
  const zero = constant(value, 0, budget);
  const remainder = binary('%', value, one, budget);
  const truncated = binary('-', value, remainder, budget);
  const negative = binary('<', remainder, zero, budget) === true;
  if (mode === 'floor' && negative) return binary('-', truncated, one, budget);
  if (mode === 'ceil' && binary('>', remainder, zero, budget) === true)
    return binary('+', truncated, one, budget);
  if (mode === 'round') {
    const half = constant(value, 0.5, budget);
    if (binary('>=', absolute(remainder, budget), half, budget) === true) {
      const operator = negative ? '-' : '+';
      return binary(operator, truncated, one, budget);
    }
  }
  return truncated;
}

function clamp(args: ScriptValue[], budget: ScriptBudget): ScriptValue {
  const value = numeric(args[0]!, budget);
  const min = numeric(args[1]!, budget);
  const max = numeric(args[2]!, budget);
  sameKind(value, min);
  sameKind(value, max);
  if (binary('>', min, max, budget) === true)
    throw new FormulaError('clamp min must not exceed max.');
  if (binary('<', value, min, budget) === true) return min;
  if (binary('>', value, max, budget) === true) return max;
  return value;
}

function checkDepth(depth: number, budget: ScriptBudget): void {
  budget.use();
  if (depth > budget.limits.depth)
    throw new ScriptControlError('limit', 'Values are nested too deeply.');
}

function equal(left: ScriptValue, right: ScriptValue, budget: ScriptBudget, depth = 0): boolean {
  checkDepth(depth, budget);
  const leftNumber = typeof left === 'number' || numberTags.has(tag(left) ?? '');
  const rightNumber = typeof right === 'number' || numberTags.has(tag(right) ?? '');
  if (leftNumber || rightNumber) {
    if (!leftNumber || !rightNumber) return false;
    return binary('==', numeric(left, budget), numeric(right, budget), budget) === true;
  }
  if (tag(left) === 'Money' || tag(right) === 'Money') {
    if (tag(left) !== tag(right)) return false;
    return binary('==', left, right, budget) === true;
  }
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object')
    return left === right;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    budget.list(left.length);
    return left.every((item, index) => equal(item, right[index]!, budget, depth + 1));
  }
  const keys = Object.keys(left);
  budget.list(keys.length);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every(
    (key) =>
      Object.hasOwn(right, key) && equal(field(left, key), field(right, key), budget, depth + 1),
  );
}

function assert(
  condition: boolean,
  message: ScriptValue | undefined,
  fallback: string,
  budget: ScriptBudget,
): ScriptValue {
  let detail = fallback;
  if (message !== undefined && message !== null) detail = text(message, budget);
  if (!condition)
    throw new ScriptFailure({ code: 'Assertion', message: detail }, { from: 0, to: 0 });
  return unit;
}

// Number tokens go straight to the shared decimal constructor, never through JSON.parse's doubles.
const jsonNumber = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

class JSONReader {
  private index = 0;

  constructor(
    private source: string,
    private budget: ScriptBudget,
  ) {
    budget.text(source);
    budget.use(source.length);
  }

  parse(): ScriptValue {
    const value = this.value(0);
    this.space();
    if (this.index !== this.source.length) this.invalid();
    return value;
  }

  private invalid(): never {
    throw new FormulaError(`Invalid JSON at character ${this.index + 1}.`);
  }

  private space(): void {
    while (this.index < this.source.length && /[\t\n\r ]/.test(this.source[this.index]!))
      this.index++;
  }

  private take(token: string): boolean {
    this.space();
    if (this.source[this.index] !== token) return false;
    this.index++;
    return true;
  }

  private string(): string {
    this.space();
    if (this.source[this.index] !== '"') return this.invalid();
    const start = this.index++;
    while (this.index < this.source.length) {
      const character = this.source[this.index++];
      if (character === '\\') this.index++;
      else if (character === '"') {
        let value: string;
        try {
          value = JSON.parse(this.source.slice(start, this.index)) as string;
        } catch {
          return this.invalid();
        }
        return this.budget.text(value);
      }
    }
    return this.invalid();
  }

  private value(depth: number): ScriptValue {
    checkDepth(depth, this.budget);
    this.space();
    const character = this.source[this.index];
    if (character === '"') return this.string();
    if (character === '[') return this.array(depth);
    if (character === '{') return this.object(depth);
    for (const [token, value] of [
      ['true', true],
      ['false', false],
      ['null', null],
    ] as const) {
      if (this.source.startsWith(token, this.index)) {
        this.index += token.length;
        return value;
      }
    }
    jsonNumber.lastIndex = this.index;
    const match = jsonNumber.exec(this.source);
    if (!match) return this.invalid();
    this.index = jsonNumber.lastIndex;
    return construct('Number', [match[0]], this.budget);
  }

  private array(depth: number): ScriptValue[] {
    this.index++;
    const values: ScriptValue[] = [];
    if (this.take(']')) return values;
    while (this.index < this.source.length) {
      if (values.length >= this.budget.limits.listLength) this.budget.list(values.length + 1);
      values.push(this.value(depth + 1));
      if (this.take(']')) return values;
      if (!this.take(',')) return this.invalid();
    }
    return this.invalid();
  }

  private object(depth: number): Record<string, ScriptValue> {
    this.index++;
    const value: Record<string, ScriptValue> = Object.create(null);
    let count = 0;
    if (this.take('}')) return value;
    while (this.index < this.source.length) {
      if (++count > this.budget.limits.listLength) this.budget.list(count);
      const key = this.string();
      if (!this.take(':')) return this.invalid();
      value[key] = this.value(depth + 1);
      if (this.take('}')) return value;
      if (!this.take(',')) return this.invalid();
    }
    return this.invalid();
  }
}

class JSONWriter {
  private output = '';

  constructor(private budget: ScriptBudget) {}

  stringify(value: ScriptValue): string {
    this.write(copyValue(value, this.budget), 0);
    return this.output;
  }

  private append(text: string): void {
    if (this.output.length + text.length > this.budget.limits.textChars)
      throw new ScriptControlError('limit', 'The JSON output exceeds the text size limit.');
    this.output += this.budget.text(text);
  }

  private write(value: ScriptValue, depth: number): void {
    checkDepth(depth, this.budget);
    if (typeof value === 'number' || numberTags.has(tag(value) ?? '')) {
      const normalized = construct('Number', [value], this.budget);
      this.append(String(field(normalized, 'value')));
      return;
    }
    if (value === null || typeof value !== 'object') {
      this.append(JSON.stringify(value));
      return;
    }
    if (Array.isArray(value)) {
      this.append('[');
      value.forEach((item, index) => {
        if (index) this.append(',');
        this.write(item, depth + 1);
      });
      this.append(']');
      return;
    }
    this.append('{');
    Object.entries(record(value)).forEach(([key, item], index) => {
      if (index) this.append(',');
      this.append(`${JSON.stringify(key)}:`);
      this.write(item, depth + 1);
    });
    this.append('}');
  }
}

const implementations = new Map<string, { min: number; max: number; run: Implementation }>();
function implement(target: string, min: number, max: number, run: Implementation): void {
  implementations.set(target, { min, max, run });
}

for (const name of ['sum', 'min', 'max'] as const)
  implement(`std.math.${name}`, 1, 1, (args, budget) => aggregate(name, args[0]!, budget));
implement('std.math.abs', 1, 1, (args, budget) => absolute(numeric(args[0]!, budget), budget));
for (const name of ['round', 'floor', 'ceil'] as const)
  implement(`std.math.${name}`, 1, 1, (args, budget) =>
    rounding(name, numeric(args[0]!, budget), budget),
  );
implement('std.math.clamp', 3, 3, clamp);
implement('std.testing.expect', 1, 2, (args, budget) => {
  if (typeof args[0] !== 'boolean') throw new FormulaError('expect needs a Boolean condition.');
  return assert(args[0], args[1], 'Expected condition to be true.', budget);
});
implement('std.testing.expectEqual', 2, 3, (args, budget) => {
  const expected = copyValue(args[0]!, budget);
  const actual = copyValue(args[1]!, budget);
  return assert(equal(expected, actual, budget), args[2], 'Expected values to be equal.', budget);
});
implement('std.data.parseJson', 1, 1, (args, budget) =>
  new JSONReader(text(args[0]!, budget), budget).parse(),
);
implement('std.data.stringifyJson', 1, 1, (args, budget) =>
  new JSONWriter(budget).stringify(args[0]!),
);
implement('std.search.contains', 2, 2, (args, budget) =>
  text(args[0]!, budget).includes(text(args[1]!, budget)),
);
implement('std.search.indexOf', 2, 2, (args, budget) => {
  const index = text(args[0]!, budget).indexOf(text(args[1]!, budget));
  return construct('Number', [index], budget);
});
for (const definition of standardRegexFunctions) {
  implement(`std.regex.${definition.name}`, definition.min, definition.max, (args, budget) => {
    const inputs = args.map((value) => text(value, budget));
    budget.use(inputs.reduce((total, value) => total + value.length, 0));
    if (!definition.run)
      throw new FormulaError(`Regular expression ${definition.name} is unavailable.`);
    const result = definition.run(inputs, budget);
    if (Array.isArray(result)) budget.list(result.length);
    if (typeof result === 'string') budget.text(result);
    return result;
  });
}

/** Undefined delegates to existing canonical host/constructor/preload dispatch, never a global name lookup. */
export function evaluateStandardLibrary(
  target: string,
  args: ScriptValue[],
  budget: ScriptBudget,
): { value: ScriptValue } | undefined {
  const implementation = implementations.get(target);
  if (!implementation) return;
  budget.use();
  if (args.length < implementation.min || args.length > implementation.max)
    throw new FormulaError(
      `${target} expects ${implementation.min}–${implementation.max} arguments.`,
    );
  return { value: implementation.run(args, budget) };
}
