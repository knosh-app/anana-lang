import { chartURL } from './charts';
import {
  FormulaBudget,
  FormulaError,
  formulaLimits,
  type FormulaRecord,
  type FormulaValue,
} from './formulas-types';
import { formulaNumber } from './formulas-values';

export interface FormulaAPIRequest {
  key: string;
  url: string;
  query: string;
  json?: string;
}

export function formulaAPIRequest(url: string, query = '.', position?: number): FormulaAPIRequest {
  if (typeof url !== 'string' || url.length > formulaLimits.apiURLChars)
    throw new FormulaError('API URLs must be text of at most 2,000 characters.', position);
  if (typeof query !== 'string' || query.length > formulaLimits.apiQueryChars)
    throw new FormulaError('API jq selectors must be text of at most 4,000 characters.', position);
  if (!query.trim())
    throw new FormulaError('Enter an API jq selector, or use . for the whole input.', position);
  let normalized: string;
  try {
    normalized = chartURL(url);
  } catch (error) {
    throw new FormulaError(
      error instanceof Error ? error.message : 'Enter a complete HTTPS JSON API URL.',
      position,
    );
  }
  if (normalized.length > formulaLimits.apiURLChars)
    throw new FormulaError('The normalized API URL exceeds 2,000 characters.', position);
  return { key: JSON.stringify([normalized, query]), url: normalized, query };
}

/** URL fragments/default ports normalize away; jq selector text is preserved exactly. */
export function formulaAPIKey(url: string, query = '.'): string {
  return formulaAPIRequest(url, query).key;
}

export function formulaJSONRequest(
  json: string,
  query = '.',
  position?: number,
): FormulaAPIRequest {
  if (typeof json !== 'string' || json.length > formulaLimits.jsonChars)
    throw new FormulaError('Serialized JSON must be text of at most 90,000 characters.', position);
  if (typeof query !== 'string' || !query.trim() || query.length > formulaLimits.apiQueryChars)
    throw new FormulaError('Use a non-empty jq selector of at most 4,000 characters.', position);
  return { key: JSON.stringify(['json', json, query]), url: '', query, json };
}

export function formulaJSONKey(json: string, query = '.'): string {
  return formulaJSONRequest(json, query).key;
}

function unsupportedValue(): never {
  throw new FormulaError(
    'API data must contain only plain JSON values, without executable properties.',
  );
}

function ownValue(value: object, key: string): unknown {
  const property = Object.getOwnPropertyDescriptor(value, key);
  if (!property || !('value' in property)) return unsupportedValue();
  return property.value;
}

function copyRecord(value: object, budget: FormulaBudget, depth: number): FormulaRecord {
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return unsupportedValue();
  const keys = Object.keys(value);
  budget.list(keys.length);
  const copied: FormulaRecord = Object.create(null);
  for (const key of keys) {
    budget.text(key);
    // Copy data properties without invoking getters; __proto__ is inert on the destination.
    copied[key] = copyFormulaAPIValue(ownValue(value, key), budget, depth + 1);
  }
  return copied;
}

/** Shared by jq conversion and evaluation so injected/cached values use the same budget. */
export function copyFormulaAPIValue(
  value: unknown,
  budget: FormulaBudget,
  depth = 0,
): FormulaValue {
  budget.use();
  if (depth > formulaLimits.depth)
    throw new FormulaError(
      'API data is nested too deeply. Use a smaller or flatter JSON response.',
    );
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return formulaNumber(value);
  if (typeof value === 'string') return budget.text(value);
  if (Array.isArray(value)) {
    budget.list(value.length);
    const copied: FormulaValue[] = [];
    for (let index = 0; index < value.length; index++)
      copied.push(copyFormulaAPIValue(ownValue(value, String(index)), budget, depth + 1));
    return copied;
  }
  if (typeof value === 'object') return copyRecord(value, budget, depth);
  return unsupportedValue();
}

/** jq output is a stream: no outputs become [], one stays scalar/list, many form a list. */
export function formulaAPIValue(outputs: unknown[]): FormulaValue {
  if (!Array.isArray(outputs)) return unsupportedValue();
  const value = outputs.length === 1 ? ownValue(outputs, '0') : outputs;
  return copyFormulaAPIValue(value, new FormulaBudget());
}
