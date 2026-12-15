import { formulaFunctions } from '../formulas-functions';
import type { HostContract, HostParameter, ScriptType } from './types';
import { nativeHostTypes } from './native-types';
import { nativeApiCatalogueVersion } from './catalogue-version';
import { privateFileCatalogue, privateFileTypes } from './file-contracts';

export const type = (name: string, ...args: ScriptType[]): ScriptType => ({
  name,
  ...(args.length ? { args } : {}),
});
const p = (name: string, nameOfType: string, optional = false): HostParameter => ({
  name,
  type: type(nameOfType),
  ...(optional ? { optional } : {}),
});
const list = (name: string, item: string, optional = false): HostParameter => ({
  name,
  type: type('List', type(item)),
  ...(optional ? { optional } : {}),
});
const choice = (name: string, values: string[], optional = false): HostParameter => ({
  name,
  type: type('Text'),
  completionChoices: values,
  ...(optional ? { optional } : {}),
});

function pure(
  name: string,
  parameters: HostParameter[],
  output: ScriptType,
  description: string,
): HostContract {
  return {
    name,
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
}
function effect(
  name: string,
  parameters: HostParameter[],
  output: ScriptType,
  mode: 'read' | 'write' | 'irreversible',
  capability: string,
  description: string,
  retry: HostContract['retry'] = mode === 'read' ? 'safe' : 'idempotent',
): HostContract {
  return {
    name,
    parameters,
    output,
    description,
    effects: [mode],
    capabilities: [capability],
    failures: ['ActionFailure'],
    cost: 100,
    retry,
  };
}
function event(
  name: string,
  parameters: HostParameter[],
  payload: string,
  description: string,
): HostContract {
  return {
    ...pure(name, parameters, type('EventSource', type(payload)), description),
    trigger: true,
  };
}

const references = [
  'document',
  'workspace',
  'teamspace',
  'connection',
  'grant',
  'automation_identity',
] as const;
const referenceTypes = [
  'DocumentRef',
  'WorkspaceRef',
  'TeamspaceRef',
  'Connection',
  'Grant',
  'AutomationIdentity',
];
const documentTarget = p('target', 'DocumentRef');
const version = p('expected_version', 'Text', true);
const schema = p('schema', 'Schema', true);
const content = list('content', 'ContentBlock');
const destination = (name: string): HostParameter => ({
  name,
  type: type('Union', type('DocumentRef'), type('WorkspaceRef'), type('TeamspaceRef')),
});

const nativeVersion = nativeApiCatalogueVersion;
const pagination = [p('limit', 'Number', true), p('cursor', 'Text', true)];
const expectedVersion = p('expected_version', 'Text');
const strictChoice = (name: string, values: string[], optional = false): HostParameter => ({
  ...choice(name, values, optional),
  type: type('Union', ...values.map((literal): ScriptType => ({ name: 'Literal', literal }))),
});
function nativeEffect(
  name: string,
  parameters: HostParameter[],
  output: string,
  mode: 'read' | 'write',
  capability: string,
  description: string,
): HostContract {
  return {
    ...effect(name, parameters, type(output), mode, capability, description),
    since: nativeVersion,
  };
}
const nativeCatalogue: HostContract[] = [
  {
    ...pure(
      'person',
      [p('id', 'Text')],
      type('PersonRef'),
      'An inert person reference; lookup checks current workspace membership.',
    ),
    since: nativeVersion,
  },
  nativeEffect(
    'read_context',
    [],
    'LaunchContext',
    'read',
    'context:read',
    'Read the pinned launch selection and authorized workspace/person. Version is the current server version, not an attestation of the earlier selection.',
  ),
  nativeEffect(
    'query_documents',
    [
      p('query', 'Text', true),
      p('parent', 'DocumentRef', true),
      strictChoice('kind', ['page', 'database'], true),
      strictChoice('search', ['title', 'body', 'title_and_body'], true),
      ...pagination,
    ],
    'DocumentPage',
    'read',
    'documents:read',
    'Page through granted documents. Default title_and_body uses the native search projection, which can lag live content. Limit defaults to 50, maximum 100.',
  ),
  {
    ...nativeEffect(
      'query_database',
      [
        documentTarget,
        p('view_id', 'Text', true),
        p('query', 'Text', true),
        list('filters', 'DatabaseFilter', true),
        p('sort', 'DatabaseSort', true),
        ...pagination,
        schema,
      ],
      'DocumentPage',
      'read',
      'documents:read',
      'Query granted child rows using saved-view filters/sort. Explicit filters AND with saved filters; explicit sort overrides. Schema validates returned properties.',
    ),
    schemaOutput: 'page_properties',
  },
  nativeEffect(
    'query_people',
    [p('query', 'Text', true), ...pagination],
    'PeoplePage',
    'read',
    'people:read',
    'Find active members of the current workspace by name or username; returns no email or preferences.',
  ),
  nativeEffect(
    'read_person',
    [p('target', 'PersonRef')],
    'Person',
    'read',
    'people:read',
    'Read a current workspace member.',
  ),
  nativeEffect(
    'read_properties',
    [documentTarget],
    'PropertySnapshot',
    'read',
    'documents:read',
    'Read values and the granted effective database schema/options. Its version is a property-state token, not a content version.',
  ),
  nativeEffect(
    'update_properties',
    [documentTarget, p('properties', 'Record'), expectedVersion],
    'PropertySnapshot',
    'write',
    'documents:write',
    'Patch existing schema IDs at the read_properties version. Null removes a value; false and zero remain values.',
  ),
  nativeEffect(
    'insert_blocks',
    [documentTarget, content, p('position', 'BlockPosition'), expectedVersion],
    'DocumentSnapshot',
    'write',
    'documents:write',
    'Insert native blocks at a parent/before anchor, guarded by the current content version.',
  ),
  nativeEffect(
    'update_block',
    [documentTarget, p('block_id', 'Text'), p('patch', 'BlockPatch'), expectedVersion],
    'DocumentSnapshot',
    'write',
    'documents:write',
    'Replace supplied type, whole props or content while preserving children and unrelated blocks.',
  ),
  nativeEffect(
    'move_blocks',
    [documentTarget, list('block_ids', 'Text'), p('position', 'BlockPosition'), expectedVersion],
    'DocumentSnapshot',
    'write',
    'documents:write',
    'Move contiguous sibling subtrees within this document, preserving IDs and order.',
  ),
  nativeEffect(
    'remove_blocks',
    [documentTarget, list('block_ids', 'Text'), expectedVersion],
    'DocumentSnapshot',
    'write',
    'documents:write',
    'Remove selected subtrees at the supplied content version.',
  ),
  nativeEffect(
    'list_calendar_events',
    [
      p('workspace', 'WorkspaceRef'),
      p('start', 'Text', true),
      p('end', 'Text', true),
      ...pagination,
    ],
    'CalendarEventPage',
    'read',
    'calendar:read',
    'List native workspace events overlapping a range. Calendar membership and enabled state are required.',
  ),
  nativeEffect(
    'read_calendar_event',
    [p('target', 'CalendarEventRef')],
    'CalendarEventSnapshot',
    'read',
    'calendar:read',
    'Read a native workspace calendar event.',
  ),
  nativeEffect(
    'create_calendar_event',
    [p('workspace', 'WorkspaceRef'), p('event', 'CalendarEventInput')],
    'CalendarEventSnapshot',
    'write',
    'calendar:write',
    'Create a native event. start/end are ISO Text, or date-only Text when allDay is true; end is exclusive.',
  ),
  nativeEffect(
    'update_calendar_event',
    [p('target', 'CalendarEventRef'), p('patch', 'CalendarEventPatch')],
    'CalendarEventSnapshot',
    'write',
    'calendar:write',
    'Patch native event fields using native last-writer semantics.',
  ),
  nativeEffect(
    'delete_calendar_event',
    [p('target', 'CalendarEventRef')],
    'Unit',
    'write',
    'calendar:write',
    'Delete a native workspace calendar event.',
  ),
  nativeEffect(
    'list_comments',
    [documentTarget, p('resolved', 'Boolean', true), ...pagination],
    'CommentPage',
    'read',
    'comments:read',
    'List page comments. The resolved filter applies to root discussions and their replies.',
  ),
  nativeEffect(
    'read_comment',
    [p('target', 'CommentRef')],
    'CommentSnapshot',
    'read',
    'comments:read',
    'Read a comment on its authorized page.',
  ),
  nativeEffect(
    'add_comment',
    [
      documentTarget,
      p('body', 'Text'),
      p('block_id', 'Text', true),
      p('quote', 'Text', true),
      list('mentions', 'CommentMention', true),
    ],
    'CommentSnapshot',
    'write',
    'comments:write',
    'Add a root discussion with optional captured quote and validated mention ranges.',
  ),
  nativeEffect(
    'reply_comment',
    [p('target', 'CommentRef'), p('body', 'Text'), list('mentions', 'CommentMention', true)],
    'CommentSnapshot',
    'write',
    'comments:write',
    'Reply to a root discussion on its authorized page.',
  ),
  nativeEffect(
    'edit_comment',
    [p('target', 'CommentRef'), p('body', 'Text'), list('mentions', 'CommentMention', true)],
    'CommentSnapshot',
    'write',
    'comments:write',
    'Edit your own comment and its validated mention ranges.',
  ),
  nativeEffect(
    'delete_comment',
    [p('target', 'CommentRef')],
    'Unit',
    'write',
    'comments:write',
    'Delete a comment under the native author/full-access rule.',
  ),
  nativeEffect(
    'resolve_comment',
    [p('target', 'CommentRef'), p('resolved', 'Boolean', true)],
    'CommentSnapshot',
    'write',
    'comments:write',
    'Resolve a discussion by default, or reopen with resolved: false, under the native author/editor rule.',
  ),
  nativeEffect(
    'list_reminders',
    [
      p('target', 'DocumentRef', true),
      strictChoice('status', ['active', 'done', 'cancelled', 'all'], true),
      ...pagination,
    ],
    'ReminderPage',
    'read',
    'reminders:read',
    'List the executing person’s reminders on granted pages. Defaults to active; requires trusted signed-in-person origin.',
  ),
  nativeEffect(
    'read_reminder',
    [p('target', 'ReminderRef')],
    'ReminderSnapshot',
    'read',
    'reminders:read',
    'Read your own reminder with current page access and trusted signed-in-person origin.',
  ),
  nativeEffect(
    'create_reminder',
    [
      documentTarget,
      p('rule', 'ReminderRule'),
      p('note', 'Text', true),
      p('block_id', 'Text', true),
      p('quote', 'Text', true),
    ],
    'ReminderSnapshot',
    'write',
    'reminders:write',
    'Create your own reminder using native timezone, date, local time and repeat rules.',
  ),
  nativeEffect(
    'edit_reminder',
    [p('target', 'ReminderRef'), p('rule', 'ReminderRule'), p('note', 'Text', true)],
    'ReminderSnapshot',
    'write',
    'reminders:write',
    'Edit your own reminder schedule and note.',
  ),
  nativeEffect(
    'snooze_reminder',
    [p('target', 'ReminderRef'), p('until', 'DateTime')],
    'ReminderSnapshot',
    'write',
    'reminders:write',
    'Snooze your active reminder to a future DateTime. Convert ISO Text with DateTime(text).',
  ),
  nativeEffect(
    'complete_reminder',
    [p('target', 'ReminderRef')],
    'ReminderSnapshot',
    'write',
    'reminders:write',
    'Complete your active reminder.',
  ),
  nativeEffect(
    'cancel_reminder',
    [p('target', 'ReminderRef')],
    'ReminderSnapshot',
    'write',
    'reminders:write',
    'Cancel your active reminder.',
  ),
  nativeEffect(
    'list_attachments',
    [documentTarget, ...pagination],
    'AttachmentPage',
    'read',
    'attachments:read',
    'List page-scoped attachment metadata.',
  ),
  nativeEffect(
    'read_attachment',
    [
      p('target', 'AttachmentRef'),
      strictChoice('encoding', ['utf8', 'base64'], true),
      p('offset', 'Number', true),
      p('limit', 'Number', true),
    ],
    'AttachmentContent',
    'read',
    'attachments:read',
    'Read whole UTF-8 files or base64 byte ranges. Limit defaults to 65536 bytes for either encoding. Base64 ranges allow 1–65536 decoded bytes (at most 87,384 text characters). UTF-8 requires offset zero, uses fatal decoding, accepts limit values of 1–262144 bytes, and permits at most 100,000 text characters. LimitExceeded distinguishes byte and character limits; use base64 ranges for larger text. Nothing is silently truncated.',
  ),
  nativeEffect(
    'create_attachment',
    [
      documentTarget,
      p('name', 'Text'),
      p('data', 'Text'),
      strictChoice('encoding', ['utf8', 'base64'], true),
      p('mime', 'Text', true),
    ],
    'AttachmentSnapshot',
    'write',
    'attachments:write',
    'Create a page attachment from UTF-8 or strict base64: 1–262144 decoded bytes and at most 100,000 characters in data. The text bound limits canonical base64 input to 75,000 decoded bytes. Defaults to UTF-8 text/plain. Larger remote files can use upload_attachment without putting bytes in script state.',
  ),
  {
    ...nativeEffect(
      'upload_attachment',
      [
        documentTarget,
        { name: 'source', type: type('Union', type('Connection'), type('URL'), type('Text')) },
        p('path', 'Text', true),
        p('name', 'Text'),
        p('mime', 'Text', true),
        p('max_bytes', 'Number', true),
      ],
      'AttachmentSnapshot',
      'write',
      'attachments:write',
      'Capture an approved public/connection GET as a page attachment, at most 8 MiB and remaining transfer/quota budget. Bytes stay in the broker.',
    ),
    capabilities: ['attachments:write', 'connections:fetch'],
  },
  nativeEffect(
    'download_attachment',
    [p('target', 'AttachmentRef')],
    'AttachmentDownload',
    'read',
    'attachments:read',
    'Return an inert authenticated-download descriptor for open(). The host rechecks access when consuming it.',
  ),
];

/** Single source of host signatures, docs, effects, capabilities and retry/cost policy. */
export const hostCatalogue: readonly HostContract[] = [
  ...nativeCatalogue,
  ...privateFileCatalogue,
  pure(
    'replace',
    [p('text', 'Text'), p('pattern', 'Text'), p('replacement', 'Text')],
    type('Text'),
    'Replace the first regular-expression match in text. This is pure text computation.',
  ),
  ...references.map((name, index) =>
    pure(
      name,
      [p('id', 'Text')],
      type(referenceTypes[index]!),
      `An inert ${name} reference. Authorization is checked when it is used.`,
    ),
  ),
  ...[
    'Integer',
    'Decimal',
    'Number',
    'Text',
    'Email',
    'PhoneNumber',
    'URL',
    'Currency',
    'TimeZone',
    'Date',
    'DateTime',
  ].map((name) => pure(name, [p('value', 'Any')], type(name), `Validate and construct ${name}.`)),
  pure(
    'Money',
    [p('amount', 'Any')],
    type('Money'),
    'Exact decimal money with no currency attached. A number literal becomes Money where Money is expected. The symbol is a display setting. Amounts round half-up to 2 decimal places only when shown, written, or rounded.',
  ),
  pure(
    'Percentage',
    [p('value', 'Any')],
    type('Percentage'),
    'A percentage in percentage points: Percentage(20) means 20.percent.',
  ),
  pure(
    'Duration',
    [
      p('amount', 'Number'),
      choice('unit', [
        'milliseconds',
        'seconds',
        'minutes',
        'hours',
        'days',
        'weeks',
        'months',
        'years',
        'business_days',
      ]),
    ],
    type('Duration'),
    'Elapsed milliseconds/seconds/minutes/hours, or calendar days/weeks/months/years/business_days.',
  ),
  pure('Address', [p('value', 'Record')], type('Address'), 'An address record.'),
  pure('success', [p('value', 'Any', true)], type('Any'), 'Continue with a success value.'),
  pure(
    'failure',
    [p('problem', 'Any')],
    type('Never'),
    'Propagate a typed failure to the nearest recover block.',
  ),
  ...['multiply', 'divide', 'add', 'subtract'].map((name) =>
    pure(
      name,
      [p('value', 'Any'), p('operand', 'Any')],
      type('Any'),
      `Receiver-first ${name}, with semantic numeric validation and legacy broadcasting.`,
    ),
  ),
  pure('lowercase', [p('text', 'Text')], type('Text'), 'Lowercase text.'),
  pure('uppercase', [p('text', 'Text')], type('Text'), 'Uppercase text.'),
  ...['paragraph', 'heading', 'bullet', 'numbered', 'quote', 'code', 'divider'].map((name) =>
    pure(
      name,
      [p('text', 'Text', name === 'divider'), p('level', 'Number', true)],
      type('ContentBlock'),
      `Construct a native ${name} content block.`,
    ),
  ),
  pure(
    'select',
    [list('values', 'Any'), p('projection', 'Any')],
    type('List', type('Any')),
    'Project item fields; select(title, status) retains named fields.',
  ),
  effect(
    'discover_documents',
    [
      p('query', 'Text', true),
      p('parent', 'DocumentRef', true),
      p('limit', 'Number', true),
      schema,
    ],
    type('List', type('DocumentRef')),
    'read',
    'documents:read',
    'Discover accessible documents inside the activation grant.',
  ),
  {
    ...effect(
      'read_document',
      [documentTarget, schema, p('formula_context', 'Boolean', true)],
      type('DocumentSnapshot'),
      'read',
      'documents:read',
      'Read an ACL-checked versioned document snapshot; schema validates its properties. Formula context includes only a bounded authorized dependency graph.',
    ),
    schemaOutput: 'properties',
  },
  effect(
    'create_document',
    [
      { ...destination('parent'), optional: true },
      p('title', 'Text'),
      list('content', 'ContentBlock', true),
      p('properties', 'Record', true),
      p('settings', 'Record', true),
      choice('kind', ['page', 'database'], true),
      p('icon', 'Text', true),
      p('schema', 'List', true),
      p('views', 'List', true),
      choice('visibility', ['private', 'workspace', 'teamspace', 'inherit'], true),
    ],
    type('DocumentRef'),
    'write',
    'documents:create',
    'Create an idempotent document. A caller may omit parent for a private workspace root; automations require an explicit destination. Explicit workspace, teamspace and document parents default to workspace, teamspace and inherited visibility respectively.',
  ),
  effect(
    'update_document',
    [
      documentTarget,
      p('properties', 'Record', true),
      p('title', 'Text', true),
      version,
      p('icon', 'Text', true),
      p('cover', 'Text', true),
    ],
    type('DocumentSnapshot'),
    'write',
    'documents:write',
    'Update typed properties or document metadata with optional optimistic version checking.',
  ),
  effect(
    'append_content',
    [documentTarget, content, version],
    type('DocumentSnapshot'),
    'write',
    'documents:write',
    'Append native content through collaboration-aware document operations.',
  ),
  effect(
    'replace_content',
    [documentTarget, content, p('expected_version', 'Text')],
    type('DocumentSnapshot'),
    'write',
    'documents:write',
    'Replace document content only at the supplied version.',
  ),
  effect(
    'replace_selected_blocks',
    [documentTarget, list('block_ids', 'Text'), content, p('expected_version', 'Text')],
    type('DocumentSnapshot'),
    'write',
    'documents:write',
    'Replace selected blocks while preserving other collaborative content.',
  ),
  effect(
    'configure_document',
    [
      documentTarget,
      p('settings', 'Record', true),
      p('schema', 'List', true),
      p('views', 'List', true),
      version,
      p('locked', 'Boolean', true),
      choice('kind', ['page', 'database'], true),
    ],
    type('DocumentSnapshot'),
    'write',
    'documents:configure',
    'Configure document settings, schema and views.',
  ),
  effect(
    'move_document',
    [documentTarget, destination('parent'), version],
    type('DocumentSnapshot'),
    'write',
    'documents:move',
    'Move a document to an authorized destination.',
  ),
  ...['archive', 'restore', 'trash'].map((operation) =>
    effect(
      `${operation}_document`,
      [documentTarget, version],
      type('DocumentSnapshot'),
      'write',
      'documents:write',
      `${operation} an authorized document.`,
    ),
  ),
  effect(
    'read_workspace',
    [p('target', 'WorkspaceRef')],
    type('WorkspaceSnapshot'),
    'read',
    'workspace:read',
    'Read authorized workspace metadata.',
  ),
  effect(
    'read_teamspace',
    [p('target', 'TeamspaceRef')],
    type('TeamspaceSnapshot'),
    'read',
    'teamspace:read',
    'Read authorized teamspace metadata.',
  ),
  effect(
    'discover_teamspaces',
    [p('workspace', 'WorkspaceRef', true)],
    type('List', type('TeamspaceRef')),
    'read',
    'teamspace:read',
    'List authorized teamspaces.',
  ),
  ...['fetch_json', 'fetch_text', 'fetch_records'].map((name) => ({
    ...effect(
      name,
      [
        { name: 'source', type: type('Union', type('Connection'), type('URL'), type('Text')) },
        p('path', 'Text', true),
        ...(name === 'fetch_records'
          ? [p('schema', 'Schema')]
          : name === 'fetch_json'
            ? [schema]
            : []),
      ],
      name === 'fetch_records'
        ? type('List', type('Any'))
        : type(name === 'fetch_text' ? 'Text' : 'Any'),
      'read',
      'connections:fetch',
      'GET bounded external data through a public URL or approved connection. Redirects, credentials and destination policy belong to the broker.',
    ),
    ...(name === 'fetch_records'
      ? { schemaOutput: 'list' as const }
      : name === 'fetch_json'
        ? { schemaOutput: 'value' as const }
        : {}),
  })),
  {
    ...effect(
      'request_json',
      [
        p('source', 'Connection'),
        p('path', 'Text'),
        choice('method', ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']),
        p('body', 'Any', true),
        schema,
      ],
      type('Any'),
      'irreversible',
      'connections:request',
      'Send an explicit GET, HEAD, POST, PUT, PATCH, DELETE or OPTIONS request through an approved connection. Ambiguous outcomes require reconciliation; automatic retry is prohibited.',
      'never',
    ),
    schemaOutput: 'value',
  },
  effect(
    'log',
    [p('message', 'Any')],
    type('Unit'),
    'write',
    'runs:log',
    'Record a private run log entry.',
  ),
  effect(
    'start',
    [p('automation', 'AutomationRef'), p('inputs', 'Record', true)],
    type('ScriptRunRef'),
    'write',
    'scripts:run',
    'Start a durable automation from the pinned source. The new run has its own authority and journal.',
  ),
  {
    name: 'wait',
    parameters: [
      p('duration', 'Duration', true),
      p('until', 'DateTime', true),
      p('timezone', 'TimeZone', true),
      p('calendar', 'Text', true),
    ],
    output: type('Unit'),
    effects: ['suspend'],
    capabilities: [],
    failures: ['ActionFailure'],
    cost: 10,
    retry: 'never',
    description:
      'Persist a wait and release hot execution. Calendar durations require an explicit timezone; business durations also require a versioned calendar.',
  },
  event(
    'command',
    [p('name', 'Text'), p('inputs', 'Action', true)],
    'CommandEvent',
    'A manually invoked command; inputs are prompted from an action descriptor.',
  ),
  event(
    'schedule',
    [
      p('every', 'Duration'),
      p('at', 'Text', true),
      p('timezone', 'TimeZone'),
      p('calendar', 'Text', true),
      p('start', 'DateTime', true),
      choice('missed', ['coalesce', 'skip'], true),
      choice('overlap', ['queue', 'skip'], true),
    ],
    'ScheduleEvent',
    'A recurring schedule with explicit timezone. Default missed ticks coalesce; overlapping runs queue.',
  ),
  event(
    'webhook',
    [p('name', 'Text'), p('schema', 'Schema')],
    'WebhookEvent',
    'An authenticated, replay-protected webhook validated against a thing schema.',
  ),
  ...['created', 'updated', 'moved', 'configured', 'archived', 'restored', 'trashed'].map(
    (eventName) =>
      event(
        `events.document.${eventName}`,
        [p('document', 'DocumentRef', true), p('filters', 'Record', true)],
        'DocumentEvent',
        `A typed document ${eventName} event.`,
      ),
  ),
  ...[
    'created',
    'updated',
    'archived',
    'restored',
    'deleting',
    'member_joined',
    'member_updated',
    'member_left',
  ].map((eventName) =>
    event(
      `events.workspace.${eventName}`,
      [p('workspace', 'WorkspaceRef'), p('filters', 'Record', true)],
      'WorkspaceEvent',
      `A typed workspace ${eventName} event.`,
    ),
  ),
  ...[
    'created',
    'updated',
    'archived',
    'restored',
    'member_joined',
    'member_updated',
    'member_left',
  ].map((eventName) =>
    event(
      `events.teamspace.${eventName}`,
      [p('teamspace', 'TeamspaceRef'), p('filters', 'Record', true)],
      'TeamspaceEvent',
      `A typed teamspace ${eventName} event.`,
    ),
  ),
  event(
    'events.teamspace.document_created',
    [p('teamspace', 'TeamspaceRef'), p('filters', 'Record', true)],
    'TeamspaceEvent',
    'A teamspace document creation event.',
  ),
];

export const formulaCatalogue = formulaFunctions;
export function catalogueMap(additional: readonly HostContract[] = []): Map<string, HostContract> {
  const map = new Map(hostCatalogue.map((entry) => [entry.name, entry]));
  for (const entry of additional) {
    if (map.has(entry.name) || formulaFunctions.some((item) => item.name === entry.name))
      throw new Error(`Cannot replace built-in action ${entry.name}.`);
    map.set(entry.name, entry);
  }
  return map;
}

/** Shapes used by both static checking and external-data validation. */
export const hostTypes: Record<string, ScriptType> = {
  AutomationRef: { name: 'AutomationRef', fields: { $type: type('Text'), name: type('Text') } },
  ScriptRunRef: {
    name: 'ScriptRunRef',
    fields: { id: type('Text'), status: type('Optional', type('Text')) },
  },
  DocumentRef: { name: 'DocumentRef', fields: { $type: type('Text'), id: type('Text') } },
  CommandEvent: {
    name: 'CommandEvent',
    fields: { inputs: type('Record'), id: type('Text'), timestamp: type('DateTime') },
  },
  ScheduleEvent: {
    name: 'ScheduleEvent',
    fields: { id: type('Text'), timestamp: type('DateTime'), scheduled_at: type('DateTime') },
  },
  WebhookEvent: {
    name: 'WebhookEvent',
    fields: { id: type('Text'), timestamp: type('DateTime'), body: type('Record') },
  },
  DocumentEvent: {
    name: 'DocumentEvent',
    fields: {
      id: type('Text'),
      timestamp: type('DateTime'),
      document: type('DocumentRef'),
      actor: type('Any'),
      provenance: type('Record'),
    },
  },
  WorkspaceEvent: {
    name: 'WorkspaceEvent',
    fields: {
      id: type('Text'),
      timestamp: type('DateTime'),
      workspace: type('WorkspaceRef'),
      member: type('Record'),
    },
  },
  TeamspaceEvent: {
    name: 'TeamspaceEvent',
    fields: {
      id: type('Text'),
      timestamp: type('DateTime'),
      teamspace: type('TeamspaceRef'),
      document: type('DocumentRef'),
    },
  },
  ActionFailure: {
    name: 'ActionFailure',
    fields: {
      code: type('Text'),
      message: type('Text'),
      retryable: type('Optional', type('Boolean')),
      details: type('Any'),
    },
  },
  ...nativeHostTypes,
  ...privateFileTypes,
};
