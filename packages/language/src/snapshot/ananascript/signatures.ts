import { hostCatalogue, type } from './catalogue';
import type { HostContract, HostParameter, ScriptType } from './types';

export interface CallableSignature {
  name: string;
  parameters: HostParameter[];
  output: ScriptType;
  description: string;
  trigger?: boolean;
  schemaOutput?: HostContract['schemaOutput'];
}

const any = type('Any');
const boolean = type('Boolean');
const number = type('Number');
const text = type('Text');
const parameter = (name: string, value: ScriptType, optional = false): HostParameter => ({
  name,
  type: value,
  optional,
});

// These are the intrinsic calls dispatched by Interpreter.call, rather than the separate formula dialect.
const intrinsicCalls = new Set([
  'replace',
  'Number',
  'Integer',
  'Decimal',
  'Money',
  'Text',
  'Date',
  'DateTime',
  'Email',
  'URL',
  'PhoneNumber',
  'TimeZone',
  'Percentage',
  'Duration',
  'document',
  'workspace',
  'teamspace',
  'connection',
  'grant',
  'automation_identity',
  'person',
  'paragraph',
  'heading',
  'bullet',
  'numbered',
  'quote',
  'code',
  'divider',
]);

export const scriptFunctions: readonly CallableSignature[] = [
  ...hostCatalogue.filter(
    (entry) =>
      entry.name !== 'wait' &&
      (!entry.intrinsic || entry.trigger || intrinsicCalls.has(entry.name)),
  ),
  {
    name: 'sum',
    parameters: [parameter('values', type('List', number))],
    output: number,
    description: 'Sum Number or Money values.',
  },
  {
    name: 'sum',
    parameters: [parameter('values', type('List', type('Money')))],
    output: type('Money'),
    description: 'Sum Money values.',
  },
  {
    name: 'api',
    parameters: [parameter('url', text), parameter('selector', text, true)],
    output: any,
    description: 'Read a preloaded literal HTTPS JSON input. The optional selector is jq.',
  },
  {
    name: 'json',
    parameters: [parameter('text', text), parameter('selector', text, true)],
    output: any,
    description: 'Read a literal JSON input. The optional selector is jq.',
  },
];

const signature = (
  name: string,
  parameters: HostParameter[],
  output: ScriptType,
  description: string,
): CallableSignature => ({ name, parameters, output, description });

/** Receiver-first surface implemented by Interpreter.method/lower. Receiver parameters are omitted. */
export function methodSignatures(receiver: ScriptType): CallableSignature[] {
  if (receiver.name === 'Literal') return methodSignatures(literalType(receiver));
  if (receiver.name === 'Optional') return methodSignatures(receiver.args?.[0] ?? any);
  if (receiver.name === 'Union') {
    const variants = (receiver.args ?? []).map(methodSignatures);
    const shared = variants
      .flat()
      .filter((entry) => variants.every((items) => items.some((item) => item.name === entry.name)));
    // Authoring-only source spans must not split otherwise identical variants.
    // A ScriptType (string `name`) drops its fieldRanges; a `fields` entry so named is kept.
    const key = (entry: CallableSignature) =>
      JSON.stringify(entry, function (this: Record<string, unknown>, name, value) {
        return name === 'fieldRanges' && typeof this.name === 'string' ? undefined : value;
      });
    return [...new Map(shared.map((entry) => [key(entry), entry])).values()];
  }
  const result: CallableSignature[] = [];
  if (receiver.name === 'Load')
    return [
      signature(
        'reload',
        [],
        type('Unit'),
        'Cancel the previous load and request fresh data. Use in a scene handler.',
      ),
    ];
  if (receiver.name === 'List') {
    const item = receiver.args?.[0] ?? any;
    for (const name of ['filter', 'find', 'some', 'every']) {
      let output = boolean;
      if (name === 'filter') output = receiver;
      if (name === 'find') output = type('Optional', item);
      result.push(
        signature(
          name,
          [parameter('predicate', boolean)],
          output,
          'Test each item using .field or (item, index) => expression.',
        ),
      );
    }
    result.push(
      signature(
        'map',
        [parameter('projection', any)],
        type('List', any),
        'Produce one result per item using .field or (item, index) => expression.',
      ),
      signature('sort', [parameter('key', any, true)], receiver, 'Sort items by a projected key.'),
      signature(
        'sum',
        [parameter('projection', any, true)],
        item,
        'Sum items, or a Number or Money projection for each item.',
      ),
      signature(
        'contains',
        [parameter('value', item)],
        boolean,
        'Test whether the list contains this value.',
      ),
      signature('length', [], number, 'The number of items.'),
    );
  }
  if (receiver.name === 'Text')
    for (const name of ['trim', 'lower', 'lowercase'])
      result.push(
        signature(
          name,
          [],
          text,
          name === 'trim' ? 'Remove surrounding whitespace.' : 'Convert text to lowercase.',
        ),
      );
  if (receiver.name === 'Text') {
    // Text.replace lowers to the raw regular-expression replacement contract, seeded with the receiver.
    const replace = hostCatalogue.find((entry) => entry.name === 'replace');
    if (replace) result.push({ ...replace, parameters: replace.parameters.slice(1) });
  }
  if (receiver.name === 'Number' || receiver.name === 'Money')
    result.push(
      signature('round', [], receiver, 'Round Money to two decimal places; keep Number unchanged.'),
    );
  if (receiver.name === 'Date')
    result.push(
      signature(
        'at',
        [parameter('time', type('Time'))],
        type('DateTime'),
        'Combine this date with a time.',
      ),
    );
  if (receiver.name === 'DocumentEvent')
    result.push(
      signature(
        'changed',
        [parameter('field', text)],
        boolean,
        'Test whether the event includes a changed field.',
      ),
    );

  const aliases: [string, string, string[]][] = [];
  if (receiver.name === 'Document' || receiver.name === 'DocumentRef')
    aliases.push(
      ['read', 'read_document', ['target']],
      ['update', 'update_document', ['target']],
      ['append', 'append_content', ['target']],
    );
  if (['Document', 'DocumentRef', 'WorkspaceRef', 'TeamspaceRef'].includes(receiver.name))
    aliases.push(['add', 'create_document', ['parent']]);
  if (['Web', 'Connection', 'URL', 'Text'].includes(receiver.name)) {
    const seeded = receiver.name === 'Web' ? [] : ['source'];
    aliases.push(
      ['get_json', 'fetch_json', seeded],
      ['get_text', 'fetch_text', seeded],
      ['get_records', 'fetch_records', seeded],
    );
  }
  if (receiver.name === 'Connection') aliases.push(['post', 'request_json', ['source', 'method']]);
  for (const [name, hostName, seeded] of aliases) {
    const contract = hostCatalogue.find((entry) => entry.name === hostName)!;
    let parameters = contract.parameters.filter((entry) => !seeded.includes(entry.name));
    if (name === 'get_json' || name === 'get_text' || name === 'get_records') {
      // Lowering takes positional source/schema, while path is a named host input.
      parameters = ['source', 'schema', 'path'].flatMap((name) => {
        const input = contract.parameters.find((entry) => entry.name === name);
        if (!input) return [];
        return [{ ...input, optional: input.optional || seeded.includes(name) }];
      });
    }
    // The method spelling supports `as:` as an alias for the schema descriptor.
    if (parameters.some((entry) => entry.name === 'schema'))
      parameters.push(parameter('as', type('Schema'), true));
    result.push({ ...contract, name, parameters });
  }
  let receiverName = receiver.name;
  if (receiverName === 'Document') receiverName = 'DocumentRef';
  for (const contract of hostCatalogue) {
    const first = contract.parameters[0];
    if (
      contract.since &&
      !contract.intrinsic &&
      first &&
      ['target', 'workspace'].includes(first.name) &&
      first.type.name === receiverName
    )
      result.push({ ...contract, parameters: contract.parameters.slice(1) });
  }
  return result;
}

/** Native properties, separate from callable methods so `length` inserts no parentheses. */
export function memberFields(receiver: ScriptType): Record<string, ScriptType> {
  if (receiver.name === 'Literal') return memberFields(literalType(receiver));
  if (receiver.name === 'Optional') return memberFields(receiver.args?.[0] ?? any);
  if (receiver.name === 'Union') {
    const variants = (receiver.args ?? []).map(memberFields);
    const fields: Record<string, ScriptType> = {};
    for (const name of Object.keys(variants[0] ?? {})) {
      if (variants.every((variant) => variant[name])) {
        const values = new Map(
          variants.map((variant) => [JSON.stringify(variant[name]), variant[name]!]),
        );
        fields[name] =
          values.size === 1 ? [...values.values()][0]! : type('Union', ...values.values());
      }
    }
    return fields;
  }
  const fields = { ...receiver.fields };
  if (receiver.name === 'Load')
    return {
      loading: boolean,
      failed: boolean,
      error: type('Optional', { name: 'Problem', fields: { code: text, message: text } }),
      value: type('Optional', receiver.args?.[0] ?? any),
      status: type(
        'Union',
        ...['loading', 'reloading', 'ready', 'failed'].map((literal) => ({
          name: 'Literal',
          literal,
        })),
      ),
    };
  if (receiver.name === 'List' || receiver.name === 'Text') fields.length = number;
  if (receiver.name === 'Document' || receiver.name === 'DocumentRef')
    fields.rows = type('List', type('Document'));
  if (receiver.name === 'Number') {
    fields.percent = type('Percent');
    for (const unit of [
      'millisecond',
      'milliseconds',
      'second',
      'seconds',
      'minute',
      'minutes',
      'hour',
      'hours',
      'day',
      'days',
      'week',
      'weeks',
      'month',
      'months',
      'year',
      'years',
      'workday',
      'workdays',
      'business_day',
      'business_days',
    ])
      fields[unit] = type('Duration');
  }
  if (receiver.name === 'Number' || receiver.name === 'Money') fields.round = receiver;
  return fields;
}

function literalType(value: ScriptType) {
  if (typeof value.literal === 'string') return text;
  if (typeof value.literal === 'boolean') return boolean;
  return number;
}
