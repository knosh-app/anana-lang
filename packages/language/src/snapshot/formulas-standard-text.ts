import type { FunctionDefinition } from './formulas-functions';
import {
  FormulaBudget,
  FormulaError,
  formulaLimits,
  type FormulaRecord,
  type FormulaValue,
} from './formulas-types';
import { formulaNumber } from './formulas-values';
import { formatStandardDate, standardDateText } from './formulas-standard-dates';
import {
  reserveStandardText,
  standardInteger,
  standardRecord,
  standardText,
  StandardTextBuilder,
} from './formulas-standard-values';

const colors = ['gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red'];
const allowedStyles = new Set([
  'b',
  'u',
  'i',
  'c',
  's',
  ...colors,
  ...colors.map((color) => `${color}_background`),
]);

function safeLink(value: string): string {
  const href = value.trim();
  if (href && !/[\u0000-\u001f\u007f\\]/.test(href)) {
    if (/^(?:\/(?!\/)|#)/.test(href)) return href;
    try {
      const url = new URL(href);
      if (
        ['http:', 'https:', 'mailto:', 'tel:'].includes(url.protocol) &&
        !url.username &&
        !url.password
      )
        return href;
    } catch {
      // Use the same local/fragment and scheme rules as Anana's safe Markdown links.
    }
  }
  throw new FormulaError(
    'link() needs an http, https, mailto, tel, local path or fragment URL without credentials.',
  );
}

function styleNames(values: FormulaValue[], budget: FormulaBudget): string[] {
  budget.list(values.length);
  return values.map((value) => {
    const name = standardText(value, budget);
    if (!allowedStyles.has(name))
      throw new FormulaError(
        `Unknown text style "${name}". Use b, u, i, c, s, a named color, or color_background.`,
      );
    return name;
  });
}

function richText(value: FormulaValue, budget: FormulaBudget): FormulaRecord {
  const text = standardText(value, budget);
  const record = standardRecord(value);
  const result: FormulaRecord = { $type: 'text', text };
  if (record?.styles !== undefined) {
    if (!Array.isArray(record.styles)) throw new FormulaError('Text styles must be a list.');
    result.styles = styleNames(record.styles, budget);
  }
  if (record?.href !== undefined) result.href = safeLink(standardText(record.href, budget));
  return result;
}

function styled(args: FormulaValue[], budget: FormulaBudget, remove: boolean): FormulaValue {
  const result = richText(args[0]!, budget);
  budget.list(args.length - 1);
  const requested = styleNames(args.slice(1), budget);
  const previous = (result.styles ?? []) as string[];
  budget.list(previous.length + requested.length);
  const styles = remove
    ? previous.filter((style) => requested.length > 0 && !requested.includes(style))
    : [...new Set([...previous, ...requested])];
  if (styles.length) result.styles = styles;
  else delete result.styles;
  // Removing styles never discards the text or the independently stored hyperlink.
  return result.styles || result.href ? result : result.text!;
}

function appendJSON(
  value: FormulaValue,
  output: StandardTextBuilder,
  budget: FormulaBudget,
  depth: number,
): void {
  budget.use();
  if (depth > formulaLimits.depth) throw new FormulaError('Formula values are nested too deeply.');
  if (typeof value === 'string') {
    budget.text(value);
    output.append('"');
    for (let index = 0; index < value.length; index++) {
      budget.use();
      // At most six output characters per input code unit; reserve before appending.
      const char = value[index]!;
      const escape = JSON.stringify(char);
      output.append(escape, 1, escape.length - 1);
    }
    output.append('"');
  } else if (Array.isArray(value)) {
    budget.list(value.length);
    output.append('[');
    value.forEach((item, index) => {
      if (index) output.append(',');
      appendJSON(item, output, budget, depth + 1);
    });
    output.append(']');
  } else if (value !== null && typeof value === 'object') {
    const record = value as FormulaRecord;
    const keys = Object.keys(record);
    budget.list(keys.length);
    output.append('{');
    keys.forEach((key, index) => {
      if (index) output.append(',');
      appendJSON(key, output, budget, depth + 1);
      output.append(':');
      appendJSON(record[key]!, output, budget, depth + 1);
    });
    output.append('}');
  } else output.append(String(value));
}

export function formatStandardValue(value: FormulaValue, budget: FormulaBudget, depth = 0): string {
  budget.use();
  if (depth > formulaLimits.depth) throw new FormulaError('Formula values are nested too deeply.');
  if (value === null) return '';
  if (typeof value === 'string') return budget.text(value);
  if (typeof value === 'boolean' || typeof value === 'number') return budget.text(String(value));
  const record = standardRecord(value);
  if (record?.$type === 'text') return standardText(value, budget);
  if (record?.$type === 'person') return standardText(record.name ?? record.id ?? '', budget);
  if (record?.$type === 'page') return standardText(record.id ?? '', budget);
  const output = new StandardTextBuilder(budget);
  if (record?.$type === 'date') {
    const start = standardDateText(value, budget);
    output.append(
      formatStandardDate(
        start,
        start.length === 10 ? 'MMMM D, YYYY' : 'MMMM D, YYYY HH:mm',
        budget,
      ),
    );
    if (record.end !== undefined) {
      output.append(' → ');
      const end = standardDateText(value, budget, true);
      output.append(
        formatStandardDate(end, end.length === 10 ? 'MMMM D, YYYY' : 'MMMM D, YYYY HH:mm', budget),
      );
    }
  } else if (Array.isArray(value)) {
    budget.list(value.length);
    value.forEach((item, index) => {
      if (index) output.append(',');
      output.append(formatStandardValue(item, budget, depth + 1));
    });
  } else appendJSON(value, output, budget, depth);
  return output.value();
}

function substring(args: FormulaValue[], budget: FormulaBudget): string {
  const text = standardText(args[0]!, budget);
  const clamp = (value: FormulaValue) =>
    Math.max(0, Math.min(text.length, standardInteger(value, 'Substring index')));
  const start = clamp(args[1]!);
  const end = args[2] === undefined ? text.length : clamp(args[2]);
  reserveStandardText(Math.max(0, end - start), budget);
  return end <= start ? '' : text.slice(start, end);
}

function repeat(args: FormulaValue[], budget: FormulaBudget): string {
  const text = standardText(args[0]!, budget);
  const count = standardInteger(args[1]!, 'Repeat count');
  if (count < 0) throw new FormulaError('Repeat count must be nonnegative.');
  reserveStandardText(text.length * count, budget);
  return text ? text.repeat(count) : '';
}

function caseText(value: FormulaValue, budget: FormulaBudget, upper: boolean): string {
  const text = standardText(value, budget);
  const output = new StandardTextBuilder(budget);
  // Unicode casing can expand a character (e.g. ß → SS), so charge each bounded piece.
  for (const char of text) {
    budget.use();
    output.append(upper ? char.toUpperCase() : char.toLowerCase());
  }
  // Lowercasing has contextual rules, such as Greek final sigma. The bound above
  // reserves the exact output length, while native casing preserves those rules.
  return upper ? output.value() : text.toLowerCase();
}

function formatNumber(args: FormulaValue[], budget: FormulaBudget): string {
  const number = formulaNumber(args[0]!);
  const format = args[1] === undefined ? 'number' : standardText(args[1], budget).toLowerCase();
  const options: Intl.NumberFormatOptions = {};
  if (format === 'percent' || format === '%') options.style = 'percent';
  else if (format === 'number' || format === 'decimal' || format === 'commas')
    options.style = 'decimal';
  else if (/^[a-z]{3}$/.test(format)) {
    options.style = 'currency';
    options.currency = format.toUpperCase();
  } else
    throw new FormulaError(
      'formatNumber() format must be "number", "decimal", "percent" or a three-letter currency code such as "usd".',
    );
  if (args[2] !== undefined) {
    const places = standardInteger(args[2], 'formatNumber() decimal places');
    if (places < 0 || places > 20)
      throw new FormulaError('formatNumber() decimal places must be from 0 to 20.');
    options.minimumFractionDigits = places;
    options.maximumFractionDigits = places;
  }
  let formatted: string;
  try {
    // A finite JS number and at most 20 decimal places have a small, bounded result.
    formatted = new Intl.NumberFormat('en-US', options).format(number);
  } catch {
    throw new FormulaError('formatNumber() could not format this number or currency.');
  }
  return budget.text(formatted);
}

export const standardTextFunctions: FunctionDefinition[] = [
  {
    name: 'empty',
    signature: 'empty(value)',
    min: 1,
    max: 1,
    description:
      'True for null, false, zero, empty text or an empty list. A list containing null still has an item.',
    example: 'empty(0)',
    run: (args) => {
      const value = args[0]!;
      return (
        value === null ||
        value === false ||
        value === 0 ||
        value === '' ||
        (Array.isArray(value) && value.length === 0) ||
        (standardRecord(value)?.$type === 'text' && standardRecord(value)?.text === '')
      );
    },
  },
  {
    name: 'length',
    signature: 'length(textOrList)',
    min: 1,
    max: 1,
    description: 'The length of text (UTF-16 code units) or number of items in a list.',
    example: 'length([1, 2, 3])',
    run: (args, budget) => {
      const value = args[0]!;
      if (!Array.isArray(value)) return standardText(value, budget).length;
      budget.list(value.length);
      return value.length;
    },
  },
  {
    name: 'substring',
    signature: 'substring(text, start, end?)',
    min: 2,
    max: 3,
    run: substring,
    description:
      'Text from the zero-based start index (inclusive) to end (exclusive). Indices clamp to the text boundaries.',
    example: 'substring("Notion", 0, 3)',
  },
  {
    name: 'lower',
    signature: 'lower(text)',
    min: 1,
    max: 1,
    description: 'Convert text to lowercase.',
    example: 'lower("NOTION")',
    run: (args, budget) => caseText(args[0]!, budget, false),
  },
  {
    name: 'upper',
    signature: 'upper(text)',
    min: 1,
    max: 1,
    description: 'Convert text to uppercase.',
    example: 'upper("notion")',
    run: (args, budget) => caseText(args[0]!, budget, true),
  },
  {
    name: 'trim',
    signature: 'trim(text)',
    min: 1,
    max: 1,
    description: 'Remove whitespace from the beginning and end of text.',
    example: 'trim(" notion ")',
    run: (args, budget) => {
      const text = standardText(args[0]!, budget);
      reserveStandardText(text.length, budget);
      return text.trim();
    },
  },
  {
    name: 'repeat',
    signature: 'repeat(text, count)',
    min: 2,
    max: 2,
    run: repeat,
    description: 'Repeat text a nonnegative whole number of times, within the text limit.',
    example: 'repeat("~=", 10)',
  },
  {
    name: 'link',
    signature: 'link(text, url)',
    min: 2,
    max: 2,
    description:
      'Create inert linked text. Supports http, https, mailto, tel and local Anana links; no network request is made.',
    example: 'link("Notion", "https://notion.so")',
    run: (args, budget) => ({
      ...richText(args[0]!, budget),
      href: safeLink(standardText(args[1]!, budget)),
    }),
  },
  {
    name: 'style',
    signature: 'style(text, styles...)',
    min: 2,
    max: 512,
    description:
      'Add b (bold), u, i, c (code), s, or gray/brown/orange/yellow/green/blue/purple/pink/red. Add _background for a background color. Returns inert text data.',
    example: 'style("Notion", "b", "blue", "gray_background")',
    run: (args, budget) => styled(args, budget, false),
  },
  {
    name: 'unstyle',
    signature: 'unstyle(text, styles...)',
    min: 1,
    max: 512,
    description:
      'Remove specified text styles, or all styles when omitted. Preserve the text and any hyperlink.',
    example: 'unstyle(style("Notion", "b", "u"), "b")',
    run: (args, budget) => styled(args, budget, true),
  },
  {
    name: 'format',
    signature: 'format(value)',
    min: 1,
    max: 1,
    description:
      'Convert a value to text. Dates use English/UTC, lists are comma-separated, and styled text keeps its plain label.',
    example: 'format(1234)',
    run: (args, budget) => formatStandardValue(args[0]!, budget),
  },
  {
    name: 'formatNumber',
    signature: 'formatNumber(number, format = "number", decimalPlaces?)',
    min: 1,
    max: 3,
    run: formatNumber,
    description:
      'Format using en-US grouping, percent, decimal or a three-letter currency such as usd. Optional decimal places range from 0 to 20.',
    example: 'formatNumber(1234.56, "usd", 0)',
  },
];
