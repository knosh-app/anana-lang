import { formulaLimits, type FormulaValue } from './formulas-types';
import { formulaPlainValue } from './formulas-values';

/** Portable chart configuration. Resolved live values are never part of this contract. */
export const chartKinds = ['verticalBar', 'horizontalBar', 'line', 'donut', 'number'] as const;
export type ChartKind = (typeof chartKinds)[number];
export const chartKindLabels: Record<ChartKind, string> = {
  verticalBar: 'Vertical bar',
  horizontalBar: 'Horizontal bar',
  line: 'Line',
  donut: 'Donut',
  number: 'Number',
};
export const chartLimits = {
  inputBytes: 1_048_576,
  configChars: 512_000,
  queryChars: 4_000,
  rows: 200,
  series: 8,
  labels: 100,
  magnitude: 1e15,
};

export interface ChartConfig {
  version: 1;
  kind: ChartKind;
  title: string;
  formula: string;
  /** @deprecated Read only when importing a legacy chart. */
  source?: 'fixed' | 'api' | 'formula';
  /** @deprecated Fixed JSON is now a formula literal. */
  data?: string;
  /** @deprecated API inputs are now literal api() calls. */
  url?: string;
  /** @deprecated jq is retained only by legacy api()/json() adapters. */
  query?: string;
  xLabel: string;
  yLabel: string;
  prefix: string;
  suffix: string;
  decimals: number;
}
export interface ChartRow {
  label: string;
  value: number;
  series: string;
}
export interface ChartData {
  rows: ChartRow[];
  labels: string[];
  series: string[];
}

export const defaultChartConfig: ChartConfig = {
  version: 1,
  kind: 'verticalBar',
  title: 'Weekly progress',
  formula:
    '[\n  {"label": "Mon", "value": 12},\n  {"label": "Tue", "value": 18},\n  {"label": "Wed", "value": 15},\n  {"label": "Thu", "value": 24},\n  {"label": "Fri", "value": 28}\n]',
  xLabel: '',
  yLabel: '',
  prefix: '',
  suffix: '',
  decimals: 2,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown, name: string, max: number) {
  if (typeof value !== 'string' || value.length > max)
    throw new Error(`${name} must be text of at most ${max.toLocaleString()} characters.`);
  return value;
}

export function chartURL(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Enter a complete HTTPS JSON API URL.');
  }
  if (url.protocol !== 'https:' || url.username || url.password)
    throw new Error('Use an HTTPS URL without embedded credentials.');
  url.hash = '';
  return url.href;
}

function chartFormula(value: Record<string, unknown>): string {
  if (value.source === undefined || value.source === 'formula')
    return text(value.formula ?? '', 'Formula', formulaLimits.chars);
  if (value.source !== 'fixed' && value.source !== 'api')
    throw new Error('Unsupported chart data source. Use a formula.');
  const query = text(value.query ?? '.', 'Legacy jq selector', chartLimits.queryChars);
  if (!query.trim()) throw new Error('Enter a jq selector, or use . for the whole input.');
  if (value.source === 'api') {
    const url = chartURL(text(value.url, 'API URL', 2_000));
    return `api(${JSON.stringify(url)}, ${JSON.stringify(query)})`;
  }
  const data = text(value.data ?? '', 'Fixed JSON', 90_000);
  return query.trim() === '.' ? data : `json(${JSON.stringify(data)}, ${JSON.stringify(query)})`;
}

/** Normalize on read without rewriting the original collaborative block. */
export function parseChartConfig(raw: string): ChartConfig {
  if (raw.length > chartLimits.configChars) throw new Error('Chart configuration is too large.');
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('Chart configuration must be valid JSON.');
  }
  if (!isRecord(value) || value.version !== 1) throw new Error('Unsupported chart configuration.');
  if (!chartKinds.includes(value.kind as ChartKind))
    throw new Error('Choose a supported chart type.');
  const config: ChartConfig = {
    version: 1,
    kind: value.kind as ChartKind,
    formula: text(chartFormula(value), 'Formula', formulaLimits.chars),
    title: text(value.title ?? '', 'Title', 200),
    xLabel: text(value.xLabel ?? '', 'Horizontal axis label', 100),
    yLabel: text(value.yLabel ?? '', 'Vertical axis label', 100),
    prefix: text(value.prefix ?? '', 'Value prefix', 20),
    suffix: text(value.suffix ?? '', 'Value suffix', 20),
    decimals: Number(value.decimals ?? 2),
  };
  if (!config.formula.trim())
    throw new Error('Write a formula that returns a number or chart rows.');
  if (!Number.isInteger(config.decimals) || config.decimals < 0 || config.decimals > 6)
    throw new Error('Decimal places must be between 0 and 6.');
  return config;
}

function chartRow(value: unknown, index: number): ChartRow {
  if (!isRecord(value))
    throw new Error(`Row ${index + 1} must contain a label and a numeric value.`);
  if (
    typeof value.value !== 'number' ||
    !Number.isFinite(value.value) ||
    Math.abs(value.value) > chartLimits.magnitude
  )
    throw new Error(`Row ${index + 1} needs a finite numeric value between −10¹⁵ and 10¹⁵.`);
  const label = text(value.label, `Row ${index + 1} label`, 200).trim();
  if (!label) throw new Error(`Row ${index + 1} needs a label.`);
  return {
    label,
    value: value.value,
    series: text(value.series ?? 'Value', 'Series name', 100).trim() || 'Value',
  };
}

/** jq emits a stream: accept one array, a stream of row objects, or one number. */
export function chartData(outputs: unknown[], kind: ChartKind): ChartData {
  const value = formulaPlainValue((outputs.length === 1 ? outputs[0] : outputs) as FormulaValue);
  const values =
    typeof value === 'number'
      ? [{ label: 'Value', value }]
      : Array.isArray(value)
        ? value
        : [value];
  if (values.length > chartLimits.rows)
    throw new Error(`Choose at most ${chartLimits.rows} rows. Filter or group your data first.`);
  const rows = values.map(chartRow);
  const labels = [...new Set(rows.map((row) => row.label))];
  const series = [...new Set(rows.map((row) => row.series))];
  if (labels.length > chartLimits.labels || series.length > chartLimits.series)
    throw new Error(
      `Charts support up to ${chartLimits.labels} labels and ${chartLimits.series} series.`,
    );
  const cells = new Set(rows.map((row) => JSON.stringify([row.label, row.series])));
  if (cells.size !== rows.length)
    throw new Error(
      'Each label and series pair must be unique. Group or sum duplicate rows first.',
    );
  if (kind === 'number' && rows.length > 1)
    throw new Error('A number chart needs one value. Select or sum the values first.');
  if (kind === 'donut' && (series.length > 1 || rows.some((row) => row.value < 0)))
    throw new Error('A donut needs one series of non-negative values.');
  return { rows, labels, series };
}

export function chartNumber(
  value: number,
  config: Pick<ChartConfig, 'prefix' | 'suffix' | 'decimals'>,
) {
  return `${config.prefix}${new Intl.NumberFormat('en', { maximumFractionDigits: config.decimals }).format(value)}${config.suffix}`;
}

export function sourceFence(language: string, source: string): string {
  let length = 3;
  for (const match of source.matchAll(/`+/g)) length = Math.max(length, match[0].length + 1);
  const fence = '`'.repeat(length);
  return `${fence}${language}\n${source}\n${fence}`;
}
