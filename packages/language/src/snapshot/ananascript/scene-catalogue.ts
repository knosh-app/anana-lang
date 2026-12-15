import { z } from 'zod';
import { scriptPathSchema } from '../script-source';
import { type } from './catalogue';
import type { Expression, HostContract, ScriptType, ScriptValue } from './types';
import type { ViewNode, SceneTree } from '../scenes/protocol';
import { validateTypedValue } from './values';
import { baseSceneCatalogueVersion, sceneCatalogueVersion } from './catalogue-version';

export { sceneCatalogueVersion } from './catalogue-version';
export const sceneRootTags = ['List', 'Grid', 'Detail', 'Form', 'Panel'] as const;
export const sceneTreeLimits = {
  elements: 2_000,
  depth: 16,
  bytes: 512 * 1024,
  patchBytes: 256 * 1024,
} as const;
export const sceneTones = ['neutral', 'accent', 'success', 'info', 'warning', 'danger'] as const;
export const sceneIconNames = [
  'alert',
  'alert-circle',
  'arrow-left',
  'arrow-right',
  'calendar',
  'check',
  'check-circle',
  'chevron-down',
  'chevron-right',
  'clipboard',
  'clock',
  'code',
  'copy',
  'download',
  'edit',
  'external-link',
  'file',
  'file-text',
  'folder',
  'globe',
  'heart',
  'image',
  'info',
  'link',
  'list',
  'mail',
  'minus',
  'more',
  'plus',
  'refresh',
  'search',
  'settings',
  'star',
  'tag',
  'trash',
  'upload',
  'user',
  'users',
  'x',
] as const;

export interface ScenePropDefinition {
  type: ScriptType;
  schema: z.ZodType;
  required?: boolean;
  description?: string;
}
export interface SceneComponentDefinition {
  since: string;
  description: string;
  props: Record<string, ScenePropDefinition>;
  schema: z.ZodType;
  children: { allowed: readonly string[]; text?: boolean; textProp?: string };
  events: Record<string, ScriptType>;
  /** Host-owned gestures, distinct from author-supplied on: handlers. */
  builtinEvents: readonly string[];
  bindings: Record<string, ScriptType>;
  root?: boolean;
}

const optional = (value: ScriptType) => type('Optional', value);
const union = (...names: string[]) => type('Union', ...names.map((name) => type(name)));
const action = (...parameters: ScriptType[]): ScriptType => ({
  name: 'Action',
  parameters,
  args: [type('Unit')],
});
const prop = (value: ScriptType, schema: z.ZodType, required = false): ScenePropDefinition => ({
  type: value,
  schema,
  required,
});
const text = (required = false, max = 100_000) => prop(type('Text'), z.string().max(max), required);
const label = (required = false) => prop(type('Text'), z.string().trim().min(1).max(240), required);
const boolean = () => prop(type('Boolean'), z.boolean());
const number = (min?: number, max?: number) => {
  let schema = z.number().finite();
  if (min !== undefined) schema = schema.min(min);
  if (max !== undefined) schema = schema.max(max);
  return prop(type('Number'), schema);
};
const choice = (values: readonly [string, ...string[]]) =>
  prop(type('Union', ...values.map((literal) => ({ name: 'Literal', literal }))), z.enum(values));
const tone = () => choice(sceneTones);
const icon = () => choice(sceneIconNames);
const json: z.ZodType<ScriptValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number().finite(),
    z.string(),
    z.array(json),
    z.record(z.string(), json),
  ]),
);
const scalar = () =>
  prop(
    union('Text', 'Number', 'Boolean'),
    z.union([z.string(), semantic('Number').schema, z.boolean()]),
  );
const semantic = (name: string, required = false) => {
  const tags: Record<string, string> = {
    Document: 'page',
    DocumentRef: 'page',
    Percent: 'Percentage',
    AttachmentDownload: 'attachment_download',
  };
  const tag = tags[name] ?? name;
  let schema: z.ZodType = z.object({ $type: z.literal(tag) }).passthrough();
  if (name === 'URL') schema = z.string().url();
  if (name === 'Email') schema = z.string().email();
  if (name === 'Text') schema = z.string();
  if (name === 'Number') schema = z.union([z.number().finite(), schema]);
  if (name === 'Boolean') schema = z.boolean();
  schema = schema.superRefine((value, context) => {
    try {
      validateTypedValue(value, type(name));
    } catch {
      context.addIssue({ code: 'custom', message: `Expected a valid ${name}.` });
    }
  });
  return prop(type(name), schema, required);
};
const list = (item: ScenePropDefinition, max = 10_000, min = 0) =>
  prop(type('List', item.type), z.array(item.schema).min(min).max(max));
const sceneRef = () =>
  prop(
    type('SceneRef'),
    z
      .object({ $type: z.literal('scene'), name: z.string(), params: z.record(z.string(), json) })
      .strict(),
  );
const target = () =>
  prop(
    union('URL', 'Document', 'AttachmentDownload'),
    z.union([
      z.string().url(),
      z.object({ $type: z.literal('page'), id: z.string().min(1) }).strict(),
      semantic('AttachmentDownload').schema,
    ]),
  );

function component(
  description: string,
  props: Record<string, ScenePropDefinition> = {},
  children: readonly string[] = [],
  options: {
    text?: boolean;
    textProp?: string;
    events?: Record<string, ScriptType>;
    builtinEvents?: readonly string[];
    bindings?: Record<string, ScriptType>;
    root?: boolean;
  } = {},
): SceneComponentDefinition {
  const shape: Record<string, z.ZodType> = {};
  for (const [name, definition] of Object.entries(props)) {
    shape[name] = definition.required ? definition.schema : definition.schema.nullish();
  }
  return {
    since: baseSceneCatalogueVersion,
    description,
    props,
    schema: z.object(shape).strict(),
    children: {
      allowed: children,
      text: options.text,
      textProp: options.text ? (options.textProp ?? 'text') : undefined,
    },
    events: options.events ?? {},
    builtinEvents: options.builtinEvents ?? [],
    bindings: options.bindings ?? {},
    root: options.root,
  };
}

const layout = ['Stack', 'Card', 'Section', 'Separator', 'Fragment'];
const content = [
  'Text',
  'Markdown',
  'Metric',
  'Table',
  'Badge',
  'Icon',
  'Image',
  'Avatar',
  'Progress',
  'Link',
  'PageLink',
  'Empty',
];
const inputs = [
  'TextField',
  'TextArea',
  'NumberField',
  'MoneyField',
  'PercentField',
  'DateField',
  'TimeField',
  'DateTimeField',
  'DurationField',
  'UrlField',
  'EmailField',
  'Checkbox',
  'Dropdown',
  'MultiSelect',
  'DocumentPicker',
];
const panelChildren = [...layout, ...content, ...inputs, 'Actions'];
const actionChildren = [
  'Action',
  'Action.Push',
  'Action.Open',
  'Action.Copy',
  'Action.Submit',
  'Actions.Section',
  'Actions.Submenu',
];
const formChildren = [...inputs, 'Form.Section', 'Form.Description', 'Separator', 'Actions'];
const actionProps = {
  title: label(true),
  icon: icon(),
  shortcut: text(false, 80),
  tone: choice(['normal', 'danger']),
  confirm: text(false, 2_000),
  disabled: boolean(),
  concurrency: choice(['drop', 'queue', 'allow']),
};
const fieldProps = {
  title: label(true),
  info: text(),
  placeholder: text(),
  error: text(),
  disabled: boolean(),
  required: boolean(),
  autofocus: boolean(),
  id: label(),
  commit: choice(['change', 'blur']),
};
function input(
  name: string,
  extras: Record<string, ScenePropDefinition> = {},
  children: string[] = [],
) {
  const value = semantic(name);
  return component(`Edit a ${name} value.`, { ...fieldProps, value, ...extras }, children, {
    bindings: { value: optional(value.type) },
    events: { change: action(optional(value.type)), blur: action() },
  });
}
const optionValue = scalar();
const itemIdentity = prop(
  union('Text', 'Number'),
  z.union([z.string(), semantic('Number').schema]),
);
const tableCell = text(false, 2_000);
const entries: Record<string, SceneComponentDefinition> = {
  List: component(
    'A searchable, keyboard-navigable list.',
    {
      title: label(),
      loading: boolean(),
      placeholder: text(),
      filtering: choice(['host', 'scene']),
      search: text(),
      selected: itemIdentity,
      detail: boolean(),
      has_more: boolean(),
    },
    ['List.Filter', 'List.Empty', 'List.Section', 'List.Item', 'Actions'],
    {
      root: true,
      bindings: { search: type('Text'), selected: optional(itemIdentity.type) },
      events: { more: action() },
    },
  ),
  'List.Filter': component(
    'Filter the list using a choice.',
    { value: optionValue, tooltip: label() },
    ['Option', 'Option.Section'],
    {
      bindings: { value: optionValue.type },
      events: { change: action(optionValue.type) },
    },
  ),
  'List.Empty': component(
    'The empty state of a list or grid.',
    { title: label(true), description: text(), icon: icon() },
    ['Actions'],
  ),
  'List.Section': component('A named group of list items.', { title: label(), subtitle: text() }, [
    'List.Item',
  ]),
  'List.Item': component(
    'One keyed row.',
    { title: label(true), subtitle: text(), icon: icon(), keywords: list(text()) },
    ['List.Item.Tag', 'List.Item.Date', 'List.Item.Text', 'List.Item.Detail', 'Actions'],
  ),
  'List.Item.Tag': component('A row badge.', { text: text(), tone: tone(), icon: icon() }, [], {
    text: true,
  }),
  'List.Item.Date': component('A row date.', {
    value: prop(
      union('Date', 'DateTime'),
      z.union([semantic('Date').schema, semantic('DateTime').schema]),
      true,
    ),
  }),
  'List.Item.Text': component('A row accessory.', { text: text(), tone: tone() }, [], {
    text: true,
  }),
  'List.Item.Detail': component('The selected row detail.', { markdown: text() }, [
    ...content,
    'Detail.Meta',
  ]),
  Grid: component(
    'A searchable grid.',
    {
      title: label(),
      columns: prop(type('Number'), z.number().int().min(2).max(8)),
      aspect: choice(['square', 'portrait', 'landscape']),
      loading: boolean(),
      search: text(),
    },
    ['Grid.Item', 'Grid.Section', 'List.Empty', 'Actions'],
    { root: true, bindings: { search: type('Text') } },
  ),
  'Grid.Item': component(
    'A keyed grid item.',
    {
      title: label(true),
      subtitle: text(),
      icon: icon(),
      src: semantic('URL'),
      alt: text(),
      keywords: list(text()),
    },
    [...content, 'Actions'],
  ),
  'Grid.Section': component('A named group of grid items.', { title: label(), subtitle: text() }, [
    'Grid.Item',
  ]),
  Detail: component(
    'Markdown with metadata and actions.',
    { title: label(), markdown: text(), loading: boolean() },
    ['Detail.Meta', 'Actions'],
    { root: true },
  ),
  'Detail.Meta': component('A detail metadata list.', {}, [
    'Detail.Meta.Label',
    'Detail.Meta.Link',
    'Detail.Meta.Tags',
    'Detail.Meta.Separator',
  ]),
  'Detail.Meta.Label': component('A labelled metadata value.', {
    title: label(true),
    text: text(),
    date: prop(
      union('Date', 'DateTime'),
      z.union([semantic('Date').schema, semantic('DateTime').schema]),
    ),
    icon: icon(),
  }),
  'Detail.Meta.Link': component('A labelled metadata link.', {
    title: label(true),
    to: semantic('URL', true),
    label: label(true),
  }),
  'Detail.Meta.Tags': component(
    'A labelled metadata tag group.',
    { title: label(true), values: list(text()) },
    ['Badge'],
  ),
  'Detail.Meta.Separator': component('Separate metadata groups.'),
  Form: component(
    'A validated form.',
    { title: label(), loading: boolean(), draft: text(false, 240) },
    formChildren,
    { root: true },
  ),
  'Form.Section': component(
    'A named group of form fields.',
    { title: label(), subtitle: text() },
    formChildren,
  ),
  'Form.Description': component('Supporting form instructions.', { text: text() }, [], {
    text: true,
  }),
  Panel: component('A compact embedded view.', { title: label() }, panelChildren, { root: true }),
  Stack: component(
    'Arrange content with token spacing.',
    {
      direction: choice(['vertical', 'horizontal']),
      gap: choice(['tight', 'normal', 'loose']),
      align: choice(['start', 'center', 'end', 'stretch']),
    },
    panelChildren,
  ),
  Card: component('Group related content.', { title: label() }, panelChildren),
  Section: component(
    'Group content under a heading.',
    { title: label(), subtitle: text() },
    panelChildren,
  ),
  Separator: component('Separate adjacent content.'),
  Fragment: component('Group siblings without a visible wrapper.', {}, []),
  Text: component(
    'Literal text.',
    { text: text(), variant: choice(['heading', 'body', 'caption', 'code']), tone: tone() },
    [],
    { text: true },
  ),
  Markdown: component('Sanitized Markdown.', { source: text() }, [], {
    text: true,
    textProp: 'source',
  }),
  Metric: component('A labelled figure.', {
    label: label(true),
    value: { ...text(), required: true },
    detail: text(),
  }),
  Table: component('A bounded table.', {
    caption: label(),
    columns: { ...list(label(), 12, 1), required: true },
    rows: { ...list(list(tableCell, 12, 1), 200), required: true },
  }),
  Badge: component('A compact status label.', { text: text(), tone: tone(), icon: icon() }, [], {
    text: true,
  }),
  Icon: component('An icon from the host set.', { name: { ...icon(), required: true } }),
  Image: component('An image fetched through the host proxy.', {
    src: semantic('URL', true),
    alt: label(true),
  }),
  Avatar: component('A named avatar.', { name: label(true), src: semantic('URL') }),
  Progress: component('Progress from zero to one.', {
    value: { ...number(0, 1), required: true },
    label: label(true),
    tone: tone(),
  }),
  Link: component('An external link.', { to: semantic('URL', true), label: label(true) }),
  PageLink: component('An Anana document link.', {
    page: semantic('Document', true),
    label: label(true),
  }),
  Empty: component(
    'An empty or failed result.',
    { title: label(true), description: text(), icon: icon() },
    ['Actions'],
  ),
  TextField: input('Text', { max_length: number(1, 100_000), secret: boolean() }),
  TextArea: input('Text', { max_length: number(1, 100_000), secret: boolean() }),
  NumberField: input('Number', { min: number(), max: number(), step: number() }),
  MoneyField: input('Money'),
  PercentField: input('Percent'),
  DateField: input('Date'),
  TimeField: input('Time'),
  DateTimeField: input('DateTime'),
  DurationField: input('Duration'),
  UrlField: input('URL'),
  EmailField: input('Email'),
  Checkbox: input('Boolean'),
  Dropdown: component(
    'Select one allowed value.',
    { ...fieldProps, value: optionValue },
    ['Option', 'Option.Section'],
    {
      bindings: { value: optional(optionValue.type) },
      events: { change: action(optionValue.type), blur: action() },
    },
  ),
  MultiSelect: component(
    'Select allowed values.',
    { ...fieldProps, value: list(optionValue) },
    ['Option', 'Option.Section'],
    {
      bindings: { value: type('List', optionValue.type) },
      events: { change: action(type('List', optionValue.type)), blur: action() },
    },
  ),
  Option: component('An allowed choice.', {
    value: { ...optionValue, required: true },
    title: label(true),
    icon: icon(),
    disabled: boolean(),
  }),
  'Option.Section': component('A named choice group.', { title: label(true) }, ['Option']),
  DocumentPicker: input('Document'),
  Actions: component('Primary, secondary and further actions.', {}, actionChildren),
  'Actions.Section': component('A named action group.', { title: label() }, actionChildren),
  'Actions.Submenu': component(
    'A nested action menu.',
    { title: label(true), icon: icon() },
    actionChildren,
  ),
  Action: component('Run a handler.', actionProps, [], { events: { press: action() } }),
  'Action.Push': component('Push another scene.', {
    ...actionProps,
    to: { ...sceneRef(), required: true },
  }),
  'Action.Open': component('Open a URL, document or authorized attachment download.', {
    ...actionProps,
    to: { ...target(), required: true },
  }),
  'Action.Copy': component('Copy text.', {
    ...actionProps,
    content: { ...text(), required: true },
  }),
  'Action.Submit': component('Validate a form and run its submit handler.', actionProps, [], {
    events: { press: action() },
  }),
};
export const sceneBuiltinUiActions: Readonly<Record<string, 'open' | 'copy' | 'push'>> = {
  'Action.Open': 'open',
  'Action.Copy': 'copy',
  'Action.Push': 'push',
  Link: 'open',
  PageLink: 'open',
  'Detail.Meta.Link': 'open',
};
for (const tag of Object.keys(sceneBuiltinUiActions)) entries[tag]!.builtinEvents = ['press'];
entries.Fragment!.children.allowed = Object.keys(entries);
export const sceneCatalogue: Readonly<Record<string, SceneComponentDefinition>> = entries;
export const sceneCatalogueMap = new Map(Object.entries(sceneCatalogue));

function ui(
  name: string,
  parameters: HostContract['parameters'],
  capability?: string,
): HostContract {
  return {
    name,
    parameters,
    output: type('Unit'),
    effects: ['ui'],
    capabilities: capability ? [capability] : [],
    failures: ['Validation'],
    cost: 1,
    retry: 'never',
    description: `Request the host's ${name} action.`,
  };
}
const parameter = (name: string, value: ScriptType, optional = false) => ({
  name,
  type: value,
  optional,
});
export const sceneUiCatalogue: readonly HostContract[] = [
  ui(
    'toast',
    [
      parameter('title', type('Text')),
      parameter('message', type('Text'), true),
      parameter('tone', tone().type, true),
    ],
    'ui:toast',
  ),
  ui('open', [parameter('target', union('URL', 'Document', 'AttachmentDownload'))], 'ui:open'),
  ui('copy', [parameter('text', type('Text'))], 'ui:clipboard'),
  ui('focus', [parameter('id', type('Text'))]),
  ui('close', []),
  ui('push', [
    parameter('target', type('SceneRef')),
    parameter('on_pop', action(type('Any')), true),
  ]),
  ui('replace', [parameter('target', type('SceneRef'))]),
  ui('pop', [parameter('result', type('Any'), true)]),
  ui('pop_to_root', [parameter('result', type('Any'), true)]),
];

/** Navigation replace is an overload, not a replacement for the pure text intrinsic. */
export const sceneAdditionalCatalogue: readonly HostContract[] = sceneUiCatalogue.filter(
  (contract) => contract.name !== 'replace',
);

/** Call only after lexical actions/callable bindings have been resolved. */
export function resolveSceneUiCall(
  call: Pick<Extract<Expression, { kind: 'call' }>, 'name' | 'args' | 'method'>,
): HostContract | undefined {
  if (call.method) return;
  if (call.name === 'replace') {
    const target = call.args[0];
    if (
      !target ||
      call.args.length !== 1 ||
      (target.name !== undefined && target.name !== 'target')
    )
      return;
  }
  return sceneUiCatalogue.find((contract) => contract.name === call.name);
}

export type SceneCatalogueNode = ViewNode;
export type SceneCatalogueTree = SceneTree;
export class SceneTreeError extends Error {
  constructor(
    message: string,
    readonly key?: string,
  ) {
    super(message);
    this.name = 'SceneTreeError';
  }
}
function bindingCompatible(actual: ScriptType, expected: ScriptType): boolean {
  if (expected.name === 'Optional') {
    const value = actual.name === 'Optional' ? actual.args?.[0] : actual;
    return !!value && !!expected.args?.[0] && bindingCompatible(value, expected.args[0]);
  }
  if (expected.name === 'Union') {
    if (actual.name === 'Union')
      return !!actual.args?.every((value) => bindingCompatible(value, expected));
    if (actual.name === 'Literal') {
      const name =
        typeof actual.literal === 'string'
          ? 'Text'
          : typeof actual.literal === 'number'
            ? 'Number'
            : 'Boolean';
      return !!expected.args?.some(
        (value) =>
          value.name === name || (value.name === 'Literal' && value.literal === actual.literal),
      );
    }
    return !!expected.args?.some((value) => bindingCompatible(actual, value));
  }
  const canonical = (name: string) =>
    name === 'DocumentRef' ? 'Document' : name === 'Percentage' ? 'Percent' : name;
  if (canonical(actual.name) !== canonical(expected.name)) return false;
  if (expected.args?.length)
    return expected.args.every(
      (value, index) => !!actual.args?.[index] && bindingCompatible(actual.args[index]!, value),
    );
  return true;
}
const keySchema = z.string().min(1).max(2_048);
const typeSchema: z.ZodType<ScriptType> = z.lazy(() =>
  z
    .object({
      name: z.string(),
      args: z.array(typeSchema).optional(),
      parameters: z.array(typeSchema).optional(),
      fields: z.record(z.string(), typeSchema).optional(),
      literal: z.union([z.string(), z.number().finite(), z.boolean()]).optional(),
      hydrated: z.boolean().optional(),
    })
    .strict(),
);
const nodeSchema = z
  .object({
    type: z.string(),
    props: z.record(z.string(), json),
    children: z.array(keySchema),
    on: z.array(z.string()).optional(),
    bind: z
      .record(
        z.string(),
        z.object({ type: z.string(), schema: typeSchema, secret: z.boolean().optional() }).strict(),
      )
      .optional(),
    source: z
      .object({
        from: z.number().int().nonnegative(),
        to: z.number().int().nonnegative(),
        path: scriptPathSchema.optional(),
      })
      .strict()
      .optional(),
    composite: z.array(z.string()).optional(),
    itemKey: itemIdentity.schema.optional(),
  })
  .strict();
const treeSchema = z
  .object({ root: keySchema, elements: z.record(keySchema, nodeSchema) })
  .strict();

/** Strict runtime validation runs after composites have expanded. */
export function validateSceneTree(value: unknown): SceneCatalogueTree {
  const parsed = treeSchema.safeParse(value);
  if (!parsed.success)
    throw new SceneTreeError(parsed.error.issues[0]?.message ?? 'Invalid scene tree.');
  const tree = parsed.data as SceneCatalogueTree;
  if (
    Object.keys(tree.elements).length > sceneTreeLimits.elements ||
    new TextEncoder().encode(JSON.stringify(tree)).byteLength > sceneTreeLimits.bytes
  )
    throw new SceneTreeError('The scene tree exceeds its size limit.');
  const visited = new Set<string>();
  const pending: { key: string; depth: number; parent?: string; optionType?: ScriptType }[] = [
    { key: tree.root, depth: 1 },
  ];
  while (pending.length) {
    const current = pending.pop()!;
    const node = tree.elements[current.key];
    if (!node || visited.has(current.key))
      throw new SceneTreeError('A child is missing, duplicated, or cyclic.', current.key);
    if (current.depth > sceneTreeLimits.depth)
      throw new SceneTreeError('The scene tree is nested too deeply.', current.key);
    visited.add(current.key);
    const definition = sceneCatalogueMap.get(node.type);
    if (!definition) throw new SceneTreeError(`Unknown component ${node.type}.`, current.key);
    const props = definition.schema.safeParse(node.props);
    if (!props.success)
      throw new SceneTreeError(`${node.type}: ${props.error.issues[0]?.message}`, current.key);
    if (!current.parent && !definition.root)
      throw new SceneTreeError(
        'A scene must return List, Grid, Detail, Form, or Panel.',
        current.key,
      );
    if (
      current.parent &&
      node.type !== 'Fragment' &&
      !sceneCatalogue[current.parent]!.children.allowed.includes(node.type)
    )
      throw new SceneTreeError(`${current.parent} does not accept ${node.type}.`, current.key);
    for (const event of node.on ?? [])
      if (!definition.events[event] && !definition.builtinEvents.includes(event))
        throw new SceneTreeError(`${node.type} has no ${event} event.`, current.key);
    for (const [binding, value] of Object.entries(node.bind ?? {})) {
      const expected = definition.bindings[binding];
      if (!expected)
        throw new SceneTreeError(`${node.type}.${binding} is not bindable.`, current.key);
      if (!bindingCompatible(value.schema, expected))
        throw new SceneTreeError(
          `${node.type}.${binding} has an incompatible bound type.`,
          current.key,
        );
    }
    if (node.type === 'Option' && current.optionType) {
      try {
        validateTypedValue(node.props.value, current.optionType);
      } catch {
        throw new SceneTreeError(
          'This option is not an allowed value of the bound field.',
          current.key,
        );
      }
    }
    if (node.type === 'Table') {
      const columns = node.props.columns as ScriptValue[];
      const rows = node.props.rows as ScriptValue[][];
      if (rows.some((row) => row.length !== columns.length))
        throw new SceneTreeError('Table rows must match the columns.', current.key);
    }
    const parent = node.type === 'Fragment' ? current.parent : node.type;
    let optionType = current.optionType;
    if (['Dropdown', 'MultiSelect', 'List.Filter'].includes(node.type) && node.bind?.value) {
      optionType = node.bind.value.schema;
      if (optionType.name === 'Optional' || optionType.name === 'List')
        optionType = optionType.args?.[0];
    }
    pending.push(
      ...node.children.map((key) => ({ key, depth: current.depth + 1, parent, optionType })),
    );
  }
  if (visited.size !== Object.keys(tree.elements).length)
    throw new SceneTreeError('The scene tree contains unreachable elements.');
  return tree;
}

/** Current and previous major catalogues are compatible; future versions require an update. */
export function supportsSceneCatalogue(version: string, host = sceneCatalogueVersion): boolean {
  const parse = (value: string) => /^(\d+)\.(\d+)\.(\d+)$/.exec(value)?.slice(1).map(Number);
  const requested = parse(version),
    current = parse(host);
  if (!requested || !current) return false;
  if (requested[0] !== current[0]) return current[0]! > 1 && requested[0] === current[0]! - 1;
  return (
    requested[1]! < current[1]! || (requested[1] === current[1] && requested[2]! <= current[2]!)
  );
}
