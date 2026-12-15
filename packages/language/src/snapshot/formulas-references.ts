import { FormulaError, formulaLimits, type FormulaReference } from './formulas-types';

const referencePart = /^[A-Za-z0-9_-]+$/;
// Hyphenated field IDs use brackets so `.amount-1` remains subtraction.
const fieldIdentifier = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const formulaBuiltinFields = new Set([
  'title',
  'id',
  'created_at',
  'updated_at',
  'created_by',
  'updated_by',
]);

export function formulaReference(
  workspace: string,
  pageId: string,
  field = '',
  property = false,
): string {
  if (!referencePart.test(workspace) || !referencePart.test(pageId))
    throw new FormulaError(
      'Use $workspace and a page ID containing letters, numbers, underscores or hyphens.',
    );
  const suffix = !field
    ? ''
    : fieldIdentifier.test(field) && !(property && formulaBuiltinFields.has(field))
      ? `.${field}`
      : `[${JSON.stringify(field)}]`;
  const source = `$${workspace}.${pageId}${suffix}`;
  if (source.length > formulaLimits.chars) throw new FormulaError('This reference is too long.');
  return source;
}

/** Find a closing quote without interpreting escapes; an unfinished string consumes the draft. */
export function quotedEnd(source: string, from: number): number {
  for (let index = from + 1; index < source.length; index++) {
    if (source[index] === '\\') index++;
    else if (source[index] === source[from]) return index + 1;
  }
  return -1;
}

/** Shared trivia handling keeps comments out of both parsing and chip/dependency scanning. */
export function skipFormulaTrivia(source: string, from: number, strict = true): number {
  while (from < source.length) {
    if (/\s/.test(source[from]!)) from++;
    else if (source.startsWith('//', from)) {
      const end = source.indexOf('\n', from + 2);
      from = end < 0 ? source.length : end + 1;
    } else if (source.startsWith('/*', from)) {
      const end = source.indexOf('*/', from + 2);
      if (end < 0 && strict) throw new FormulaError('Close this comment with */.', from);
      from = end < 0 ? source.length : end + 2;
    } else break;
  }
  return from;
}

export function referenceAt(source: string, from: number): FormulaReference | undefined {
  const prefix = /^\$([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)/.exec(source.slice(from));
  if (!prefix) return;
  const start = from + prefix[0].length;
  const base = { workspace: prefix[1]!, pageId: prefix[2]!, from };
  if (source[start] === '.') {
    const field = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(start + 1))?.[0];
    if (field) {
      const to = start + 1 + field.length;
      if (source[skipFormulaTrivia(source, to, false)] !== '(') return { ...base, field, to };
    }
  }
  if (source.slice(start, start + 2) !== '["') return { ...base, field: '', to: start };
  const end = quotedEnd(source, start + 1);
  if (end < 0 || source[end] !== ']') return;
  try {
    const field: unknown = JSON.parse(source.slice(start + 1, end));
    if (typeof field === 'string')
      return {
        ...base,
        field,
        ...(formulaBuiltinFields.has(field) ? { property: true } : {}),
        to: end + 1,
      };
  } catch {
    // The chip scanner must also work while a bracket field is being edited.
  }
}

/** Tolerates incomplete editor syntax; scans only up to the formula character limit. */
export function scanFormulaReferences(source: string): FormulaReference[] {
  const draft = source.slice(0, formulaLimits.chars);
  const result: FormulaReference[] = [];
  for (let index = 0; index < draft.length; index++) {
    const next = skipFormulaTrivia(draft, index, false);
    if (next !== index) {
      index = next - 1;
      continue;
    }
    if (draft[index] === '"' || draft[index] === "'") {
      const end = quotedEnd(draft, index);
      if (end < 0) break;
      index = end - 1;
    } else if (draft[index] === '$') {
      const reference = referenceAt(draft, index);
      if (!reference) continue;
      result.push(reference);
      index = reference.to - 1;
    }
  }
  return result;
}
