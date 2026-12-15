import { hostCatalogue, hostTypes, type } from './catalogue';
import { sceneCatalogue, sceneUiCatalogue } from './scene-catalogue';
import type {
  HostContract,
  HostParameter,
  ModuleExport,
  ModuleSignature,
  ScriptType,
} from './types';

const descriptors = new Map<string, ModuleExport>();
const hosts = new Map(hostCatalogue.map((contract) => [contract.name, contract]));
const uiActions = new Map(sceneUiCatalogue.map((contract) => [contract.name, contract]));
const any = type('Any');
const text = type('Text');
const number = type('Number');
const boolean = type('Boolean');
const parameter = (name: string, value: ScriptType, optional = false): HostParameter => ({
  name,
  type: value,
  ...(optional ? { optional } : {}),
});

function register(descriptor: ModuleExport): ModuleExport {
  if (descriptors.has(descriptor.id)) throw new Error(`Duplicate module export ${descriptor.id}.`);
  descriptors.set(descriptor.id, descriptor);
  return descriptor;
}

function namespace(id: string, entries: readonly ModuleExport[]): ModuleExport {
  const exports = Object.fromEntries(entries.map((entry) => [entry.name, entry]));
  return register({
    id,
    name: id.split('.').at(-1)!,
    kind: 'namespace',
    type: {
      name: 'Module',
      fields: Object.fromEntries(entries.map((entry) => [entry.name, entry.type])),
    },
    exports,
  });
}

function callable(
  module: string,
  name: string,
  contract: HostContract,
  target = contract.name,
  signatures: readonly ModuleSignature[] = [contract],
): ModuleExport {
  return register({
    id: `${module}.${name}`,
    name,
    kind: 'callable',
    type: {
      name: 'Action',
      parameters: contract.parameters.map((parameter) => parameter.type),
      args: [contract.output],
    },
    signatures: signatures.map((signature) => ({ ...signature, name })),
    contract,
    target,
  });
}

function host(module: string, name: string, contracts = hosts): ModuleExport {
  const contract = contracts.get(name);
  if (!contract) throw new Error(`Missing built-in contract ${name}.`);
  return callable(module, name, contract);
}

function hostModule(id: string, names: readonly string[], contracts = hosts): ModuleExport {
  return namespace(
    id,
    names.map((name) => host(id, name, contracts)),
  );
}

function pure(
  module: string,
  name: string,
  parameters: HostParameter[],
  output: ScriptType,
  description: string,
  overloads?: readonly ModuleSignature[],
): ModuleExport {
  const target = `${module}.${name}`;
  const contract: HostContract = {
    name: target,
    parameters,
    output,
    description,
    effects: ['pure'],
    capabilities: [],
    failures: ['Validation'],
    cost: 1,
    retry: 'never',
    intrinsic: true,
  };
  return callable(module, name, contract, target, overloads);
}

function contextual(
  module: string,
  name: NonNullable<ModuleExport['context']>,
  value: ScriptType,
): ModuleExport {
  return register({ id: `${module}.${name}`, name, kind: 'value', type: value, context: name });
}

function mathExport(
  name: string,
  shape: 'list' | 'unary' | 'clamp',
  description: string,
): ModuleExport {
  const signatures = ['Number', 'Money'].map((kind): ModuleSignature => {
    const numeric = type(kind);
    let parameters = [parameter('value', numeric)];
    if (shape === 'list') parameters = [parameter('values', type('List', numeric))];
    if (shape === 'clamp') parameters.push(parameter('min', numeric), parameter('max', numeric));
    return { name, parameters, output: numeric, description };
  });
  const first = signatures[0]!;
  return pure('std.math', name, first.parameters, first.output, description, signatures);
}

const math = namespace('std.math', [
  mathExport(
    'sum',
    'list',
    'Sum a list of Numbers or a list of Money with exact decimal arithmetic. An empty list returns Number zero.',
  ),
  mathExport('abs', 'unary', 'The absolute value, preserving Number or Money.'),
  mathExport('min', 'list', 'The smallest value in a non-empty list of Numbers or Money.'),
  mathExport('max', 'list', 'The largest value in a non-empty list of Numbers or Money.'),
  mathExport(
    'round',
    'unary',
    'Round Number to an integer, or Money to two decimal places. Ties round away from zero.',
  ),
  mathExport('floor', 'unary', 'Round down to an integer, preserving Number or Money.'),
  mathExport('ceil', 'unary', 'Round up to an integer, preserving Number or Money.'),
  mathExport(
    'clamp',
    'clamp',
    'Constrain a value to inclusive min and max of the same numeric kind. Min must not exceed max.',
  ),
]);

const assertion = (name: string, parameters: HostParameter[], description: string) => {
  const entry = pure('std.testing', name, parameters, type('Unit'), description);
  entry.contract!.failures = ['Validation', 'Assertion'];
  return entry;
};
const testing = namespace('std.testing', [
  assertion(
    'expect',
    [parameter('condition', boolean), parameter('message', text, true)],
    'Fail with Assertion unless condition is true.',
  ),
  assertion(
    'expectEqual',
    [parameter('expected', any), parameter('actual', any), parameter('message', text, true)],
    'Compare nested values and exact numbers; fail with Assertion if they differ.',
  ),
]);

const data = namespace('std.data', [
  ...[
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
  ].map((name) => host('std.data', name)),
  callable('std.data', 'json', {
    name: 'json',
    parameters: [parameter('text', text), parameter('selector', text, true)],
    output: any,
    description:
      'Read literal JSON with an optional literal jq selector. For dynamic text use parseJson.',
    effects: ['pure'],
    capabilities: [],
    failures: ['Validation'],
    cost: 1,
    retry: 'never',
    intrinsic: true,
  }),
  pure(
    'std.data',
    'parseJson',
    [parameter('text', text)],
    any,
    'Parse bounded JSON text, preserving exact Number values and inert records.',
  ),
  pure(
    'std.data',
    'stringifyJson',
    [parameter('value', any)],
    text,
    'Encode bounded inert values as JSON. Exact Number values remain JSON numbers; Money and other semantic records retain their tags.',
  ),
  contextual('std.data', 'today', type('Date')),
  contextual('std.data', 'now', type('DateTime')),
]);

const regex = namespace('std.regex', [
  pure(
    'std.regex',
    'test',
    [parameter('text', text), parameter('pattern', text)],
    boolean,
    'Test a case-sensitive regular expression, limited to 4,000 pattern characters.',
  ),
  pure(
    'std.regex',
    'match',
    [parameter('text', text), parameter('pattern', text)],
    type('List', text),
    'Return all full matches. Capture groups are not separate items; zero-width matches progress safely.',
  ),
  ...['replace', 'replaceAll'].map((name) =>
    pure(
      'std.regex',
      name,
      [parameter('text', text), parameter('pattern', text), parameter('replacement', text)],
      text,
      'Replace the first match (replace) or every match (replaceAll), with bounded output and standard $1, $&, $$ replacement tokens.',
    ),
  ),
]);

const search = namespace('std.search', [
  pure(
    'std.search',
    'contains',
    [parameter('text', text), parameter('query', text)],
    boolean,
    'Test case-sensitive literal substring membership.',
  ),
  pure(
    'std.search',
    'indexOf',
    [parameter('text', text), parameter('query', text)],
    number,
    'The first zero-based UTF-16 substring index, or -1 when absent.',
  ),
]);

const net = namespace('std.net', [
  ...['connection', 'fetch_json', 'fetch_text', 'fetch_records', 'request_json'].map((name) =>
    host('std.net', name),
  ),
  callable('std.net', 'api', {
    name: 'api',
    parameters: [parameter('url', text), parameter('selector', text, true)],
    output: any,
    description: 'Read a preloaded literal HTTPS JSON input with an optional literal jq selector.',
    effects: ['read'],
    capabilities: ['connections:fetch'],
    failures: ['ActionFailure'],
    cost: 100,
    retry: 'safe',
    intrinsic: true,
  }),
  contextual('std.net', 'web', type('Web')),
]);

const fs = namespace('std.fs', [
  ...[
    'list_attachments',
    'read_attachment',
    'create_attachment',
    'upload_attachment',
    'download_attachment',
  ].map((name) => host('std.fs', name)),
  ...Object.entries({
    readFile: 'read_file',
    writeFile: 'write_file',
    listFiles: 'list_files',
    removeFile: 'remove_file',
  }).map(([name, target]) => callable('std.fs', name, hosts.get(target)!)),
]);

function triggerTree(): ModuleExport {
  const events = ['document', 'workspace', 'teamspace'].map((domain) => {
    const prefix = `events.${domain}.`;
    const entries = hostCatalogue.filter(
      (contract) => contract.trigger && contract.name.startsWith(prefix),
    );
    return namespace(
      `core.triggers.events.${domain}`,
      entries.map((contract) =>
        callable(`core.triggers.events.${domain}`, contract.name.slice(prefix.length), contract),
      ),
    );
  });
  return namespace('core.triggers', [
    ...['command', 'schedule', 'webhook'].map((name) => host('core.triggers', name)),
    namespace('core.triggers.events', events),
  ]);
}

function uiModule(): ModuleExport {
  const tags = Object.keys(sceneCatalogue);
  const component = (tag: string): ModuleExport => {
    const prefix = `${tag}.`;
    const children = tags
      .filter((name) => name.startsWith(prefix) && !name.slice(prefix.length).includes('.'))
      .map(component);
    return register({
      id: `core.ui.${tag}`,
      name: tag.split('.').at(-1)!,
      kind: 'tag',
      type: {
        name: 'Component',
        fields: Object.fromEntries(children.map((child) => [child.name, child.type])),
      },
      target: tag,
      ...(children.length
        ? { exports: Object.fromEntries(children.map((child) => [child.name, child])) }
        : {}),
    });
  };
  return namespace('core.ui', [
    ...tags.filter((name) => !name.includes('.')).map(component),
    host('core.ui', 'focus', uiActions),
  ]);
}

const core = namespace('core', [
  namespace('core.context', [
    host('core.context', 'read_context'),
    contextual('core.context', 'env', {
      name: 'SceneEnv',
      fields: {
        theme: text,
        locale: text,
        time_zone: text,
        reduced_motion: boolean,
        placement: text,
        viewport: { name: 'Record', fields: { width: number, height: number } },
      },
    }),
    contextual('core.context', 'preferences', type('Record')),
  ]),
  hostModule('core.documents', [
    'document',
    'discover_documents',
    'query_documents',
    'query_database',
    'read_document',
    'create_document',
    'update_document',
    'configure_document',
    'move_document',
    'archive_document',
    'restore_document',
    'trash_document',
    'read_properties',
    'update_properties',
  ]),
  hostModule('core.workspaces', [
    'workspace',
    'teamspace',
    'read_workspace',
    'read_teamspace',
    'discover_teamspaces',
  ]),
  hostModule('core.people', ['person', 'query_people', 'read_person']),
  hostModule('core.content', [
    'paragraph',
    'heading',
    'bullet',
    'numbered',
    'quote',
    'code',
    'divider',
    'append_content',
    'replace_content',
    'replace_selected_blocks',
    'insert_blocks',
    'update_block',
    'move_blocks',
    'remove_blocks',
  ]),
  hostModule('core.calendar', [
    'list_calendar_events',
    'read_calendar_event',
    'create_calendar_event',
    'update_calendar_event',
    'delete_calendar_event',
  ]),
  hostModule('core.comments', [
    'list_comments',
    'read_comment',
    'add_comment',
    'reply_comment',
    'edit_comment',
    'delete_comment',
    'resolve_comment',
  ]),
  hostModule('core.reminders', [
    'list_reminders',
    'read_reminder',
    'create_reminder',
    'edit_reminder',
    'snooze_reminder',
    'complete_reminder',
    'cancel_reminder',
  ]),
  namespace('core.automation', [
    ...['start', 'grant', 'automation_identity'].map((name) => host('core.automation', name)),
    contextual('core.automation', 'caller', type('Caller')),
  ]),
  triggerTree(),
  hostModule(
    'core.navigation',
    ['pop', 'push', 'replace', 'pop_to_root', 'open', 'close'],
    uiActions,
  ),
  hostModule('core.notification', ['toast'], uiActions),
  hostModule('core.clipboard', ['copy'], uiActions),
  uiModule(),
  namespace(
    'core.types',
    Object.entries(hostTypes).map(([name, value]) =>
      register({
        id: `core.types.${name}`,
        name,
        kind: 'type',
        type: value,
        target: name,
      }),
    ),
  ),
]);
const std = namespace('std', [
  hostModule('std.io', ['log']),
  math,
  fs,
  net,
  testing,
  data,
  regex,
  search,
]);

/** Runtime, editor and documentation consume these same descriptors; no ambient fallback is implied. */
export const builtinModules: Readonly<Record<'std' | 'core', ModuleExport>> = Object.freeze({
  std,
  core,
});
const imports = new Map<string, ModuleExport>([
  ['std', std],
  ['core', core],
]);
for (const root of [std, core]) {
  for (const [name, descriptor] of Object.entries(root.exports!)) {
    imports.set(descriptor.id, descriptor);
    imports.set(name, descriptor);
  }
}
export const builtinModuleSpecifiers: readonly string[] = Object.freeze([...imports.keys()]);

export function getBuiltinModule(specifier: string): ModuleExport | undefined {
  return imports.get(specifier);
}

export function getModuleExport(id: string): ModuleExport | undefined {
  return descriptors.get(id);
}
