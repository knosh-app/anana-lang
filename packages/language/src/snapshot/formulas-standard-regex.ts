import type { FunctionDefinition } from './formulas-functions';
import { FormulaBudget, FormulaError, formulaLimits, type FormulaValue } from './formulas-types';
import { standardText, StandardTextBuilder } from './formulas-standard-values';

function compile(pattern: string): RegExp {
  if (pattern.length > 4000)
    throw new FormulaError('Regular expressions support at most 4,000 characters.');
  try {
    return new RegExp(pattern, 'g');
  } catch {
    throw new FormulaError(
      'Invalid regular expression. Check its brackets, escapes and quantifiers.',
    );
  }
}

function eachMatch(
  text: string,
  regex: RegExp,
  budget: FormulaBudget,
  visit: (match: RegExpExecArray) => boolean,
): void {
  for (let match = regex.exec(text); match !== null; match = regex.exec(text)) {
    budget.list(match.length);
    if (!visit(match)) return;
    // Native exec does not advance for zero-width matches. Advancing by one code
    // unit matches the non-Unicode RegExp semantics and also terminates at EOF.
    if (match[0].length === 0) {
      if (regex.lastIndex >= text.length) return;
      regex.lastIndex++;
    }
  }
}

function matches(args: FormulaValue[], budget: FormulaBudget): FormulaValue[] {
  const text = standardText(args[0]!, budget);
  const regex = compile(standardText(args[1]!, budget));
  const result: FormulaValue[] = [];
  eachMatch(text, regex, budget, (match) => {
    if (result.length >= formulaLimits.listLength)
      throw new FormulaError('Lists support at most 10,000 records.');
    budget.use();
    result.push(budget.text(match[0]));
    return true;
  });
  return result;
}

/** Expand replacement tokens in bounded pieces, never through native replace(). */
function appendReplacement(
  replacement: string,
  match: RegExpExecArray,
  text: string,
  output: StandardTextBuilder,
  budget: FormulaBudget,
): void {
  let literal = 0;
  for (let index = 0; index < replacement.length; index++) {
    budget.use();
    if (replacement[index] !== '$') continue;
    const token = replacement[index + 1];
    let value: string | undefined;
    let from = 0;
    let to: number | undefined;
    let consumed = 1;
    if (token === '$') value = '$';
    else if (token === '&') value = match[0];
    else if (token === '`') {
      value = text;
      to = match.index;
    } else if (token === "'") {
      value = text;
      from = match.index + match[0].length;
    } else if (token && /\d/.test(token)) {
      let capture = Number(token);
      const next = replacement[index + 2];
      if (next && /\d/.test(next) && capture * 10 + Number(next) < match.length) {
        capture = capture * 10 + Number(next);
        consumed++;
      }
      if (capture > 0 && capture < match.length) value = match[capture] ?? '';
    } else if (token === '<' && match.groups) {
      const close = replacement.indexOf('>', index + 2);
      if (close !== -1) {
        const name = replacement.slice(index + 2, close);
        value = Object.hasOwn(match.groups, name) ? (match.groups[name] ?? '') : '';
        consumed = close - index;
      }
    }
    if (value === undefined) continue;
    output.append(replacement, literal, index);
    output.append(value, from, to ?? value.length);
    index += consumed;
    literal = index + 1;
  }
  output.append(replacement, literal);
}

function replace(args: FormulaValue[], budget: FormulaBudget, all: boolean): string {
  const text = standardText(args[0]!, budget);
  const regex = compile(standardText(args[1]!, budget));
  const replacement = standardText(args[2]!, budget);
  const result = new StandardTextBuilder(budget);
  let last = 0;
  eachMatch(text, regex, budget, (match) => {
    result.append(text, last, match.index);
    appendReplacement(replacement, match, text, result, budget);
    last = match.index + match[0].length;
    return all;
  });
  result.append(text, last);
  return result.value();
}

export const standardRegexFunctions: FunctionDefinition[] = [
  {
    name: 'test',
    signature: 'test(text, pattern)',
    min: 2,
    max: 2,
    description:
      'Whether text matches a case-sensitive JavaScript regular expression. Patterns are limited to 4,000 characters.',
    example: 'test("Notion", "Not")',
    run: (args, budget) => {
      const text = standardText(args[0]!, budget);
      return compile(standardText(args[1]!, budget)).test(text);
    },
  },
  {
    name: 'match',
    signature: 'match(text, pattern)',
    min: 2,
    max: 2,
    run: matches,
    description:
      'All full regular-expression matches as a list; capture groups are not separate items.',
    example: 'match("Notion 123 Notion 456", "\\\\d+")',
  },
  {
    name: 'replace',
    signature: 'replace(text, pattern, replacement)',
    min: 3,
    max: 3,
    description:
      'Replace the first regular-expression match. Supports $1 capture groups, $& match and $$ literal dollar, with bounded output.',
    example: 'replace("Notion Notion", "N", "M")',
    run: (args, budget) => replace(args, budget, false),
  },
  {
    name: 'replaceAll',
    signature: 'replaceAll(text, pattern, replacement)',
    min: 3,
    max: 3,
    description:
      'Replace every regular-expression match. Zero-width patterns progress safely and output stays within the text limit.',
    example: 'replaceAll("Notion Notion", "N", "M")',
    run: (args, budget) => replace(args, budget, true),
  },
];
