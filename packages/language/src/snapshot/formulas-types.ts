import type { Page, PersonSummary } from './types';

export interface FormulaReference {
  workspace: string;
  pageId: string;
  /** An empty field denotes the page/database itself. */
  field: string;
  /** Brackets distinguish a custom property from reserved built-in metadata. */
  property?: boolean;
  /** Zero-based UTF-16 offsets covering the entire reference, with an exclusive end. */
  from: number;
  to: number;
}

export interface FormulaContext {
  workspace: { id: string; slug: string };
  /** The caller supplies only pages accessible to the current viewer. */
  pages: readonly Page[];
  pageId?: string;
  people?: readonly PersonSummary[];
  /** Literal API dependencies are loaded by the caller, independently of workspace values. */
  apiValues?: ReadonlyMap<string, FormulaValue>;
  apiErrors?: ReadonlyMap<string, string>;
  /** Named values bound as top-level variables, such as a form submission's `answers`. */
  inputs?: Readonly<Record<string, FormulaValue>>;
}

export type FormulaScalar = string | number | boolean | null;
export interface FormulaRow {
  label: string;
  value: number;
  series?: string;
}
export interface FormulaRecord {
  [key: string]: FormulaValue;
}
export interface FormulaPage extends FormulaRecord {
  $type: 'page';
  id: string;
}
export interface FormulaPerson extends FormulaRecord {
  $type: 'person';
  id: string;
  name: string;
  email: string | null;
}
export type FormulaValue = FormulaScalar | FormulaRow | FormulaRecord | FormulaValue[];

export class FormulaError extends Error {
  constructor(
    message: string,
    public position?: number,
  ) {
    super(message);
    this.name = 'FormulaError';
  }
}

export const formulaLimits = {
  chars: 256_000,
  nodes: 8_192,
  depth: 64,
  listLength: 10_000,
  // Allow ordinary filter/map/aggregate chains across a full 10,000-record list.
  work: 500_000,
  textChars: 100_000,
  textWork: 2_000_000,
  apiRequests: 4,
  apiURLChars: 2_000,
  apiQueryChars: 4_000,
  jsonChars: 90_000,
  constantInputs: 8,
} as const;

/** One budget spans reference resolution and every operation in an evaluation. */
export class FormulaBudget {
  private remainingWork: number = formulaLimits.work;
  private remainingText: number = formulaLimits.textWork;
  timestamp: string;
  /** Distinguish record columns from a single record's multi-value property. */
  readonly columns = new WeakSet<FormulaValue[]>();

  constructor(timestamp = new Date().toISOString()) {
    this.timestamp = timestamp;
  }

  use(amount = 1) {
    this.remainingWork -= amount;
    if (this.remainingWork < 0)
      throw new FormulaError('Formula work limit exceeded. Use fewer records or operations.');
  }

  list(length: number) {
    if (length > formulaLimits.listLength)
      throw new FormulaError(
        `Lists support at most ${formulaLimits.listLength.toLocaleString()} records.`,
      );
    this.use(length);
  }

  text(value: string) {
    this.remainingText -= value.length;
    if (value.length > formulaLimits.textChars || this.remainingText < 0)
      throw new FormulaError('Formula text limit exceeded. Use shorter text or fewer records.');
    return value;
  }
}
