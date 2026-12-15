import { ScriptModuleGraph } from './module-linking';
import { resolveType } from './type-resolution';
import type {
  Block,
  Expression,
  ModuleDeclaration,
  SceneDeclaration,
  ScriptProgram,
  ScriptType,
  ScriptValue,
} from './types';

export { resolveType, typeText } from './type-resolution';

export function expressionChildren(node: Expression): Expression[] {
  switch (node.kind) {
    case 'element':
      return [
        ...node.attributes.map((attribute) => attribute.value),
        ...node.children.filter((child): child is Expression => child.kind !== 'markup_text'),
      ];
    case 'array':
      return node.items;
    case 'object':
      return node.entries.map((entry) => entry.value);
    case 'member':
      return [node.object, node.key];
    case 'is':
      return [node.value];
    case 'lambda':
      return node.body.kind === 'block' ? blockExpressions(node.body) : [node.body];
    case 'async':
      return node.body.kind === 'block' ? blockExpressions(node.body) : [node.body];
    case 'try':
      return [...blockExpressions(node.body), ...blockExpressions(node.handler)];
    case 'for':
      return [node.collection, ...blockExpressions(node.body)];
    case 'wait':
      return node.limit ? [node.target, node.limit] : [node.target];
    case 'unary':
      return [node.value];
    case 'binary':
      return [node.left, node.right];
    case 'call':
      return [...(node.callee ? [node.callee] : []), ...node.args.map((arg) => arg.value)];
    case 'pipeline':
      return [node.input, node.stage];
    case 'conditional':
      return [node.condition, node.yes, node.no];
    case 'if':
      return [
        node.condition,
        ...blockExpressions(node.yes),
        ...(node.no ? (node.no.kind === 'block' ? blockExpressions(node.no) : [node.no]) : []),
      ];
    case 'each':
      return blockExpressions(node.body);
    case 'repeat':
      return [...node.args.map((arg) => arg.value), ...blockExpressions(node.body)];
    case 'recover':
      return [node.value, ...blockExpressions(node.body)];
    case 'retry':
      return [...node.args.map((arg) => arg.value), ...blockExpressions(node.body)];
    default:
      return [];
  }
}
export function blockExpressions(block: Block): Expression[] {
  return block.steps.flatMap((step) => {
    if (step.kind === 'assign') return [step.target, step.value];
    return 'value' in step && step.value ? [step.value] : [];
  });
}
export function programExpressions(program: ScriptProgram): Expression[] {
  const expressions = blockExpressions(program.body);
  for (const module of program.modules ?? [])
    expressions.push(
      ...programExpressions({ ...program, ...module, kind: 'program', modules: module.modules }),
    );
  const defaults = (parameters: { default?: Expression }[]) =>
    parameters.flatMap((parameter) => (parameter.default ? [parameter.default] : []));
  for (const declaration of program.declarations) {
    if (declaration.kind === 'thing') {
      expressions.push(...defaults(declaration.fields));
      continue;
    }
    expressions.push(...defaults(declaration.parameters));
    if (declaration.kind === 'scene') {
      if (declaration.trigger) expressions.push(declaration.trigger.source);
      for (const item of declaration.items) {
        if (item.kind === 'state' && item.initial) expressions.push(item.initial);
        if (item.kind === 'load') expressions.push(item.value);
        if (item.kind === 'state' || item.kind === 'load')
          expressions.push(
            ...item.modifiers.flatMap((modifier) =>
              modifier.args.map((argument) => argument.value),
            ),
          );
        if (item.kind === 'hook' && item.interval) expressions.push(item.interval);
        if (item.kind === 'action') expressions.push(...defaults(item.parameters));
        if (item.kind === 'thing') expressions.push(...defaults(item.fields));
        if ('body' in item) expressions.push(...blockExpressions(item.body));
      }
      continue;
    }
    expressions.push(...blockExpressions(declaration.body));
    if (declaration.kind === 'automation') {
      const activation = declaration.activation?.map((argument) => argument.value) ?? [];
      expressions.push(declaration.trigger.source, ...activation);
      if (declaration.where) expressions.push(declaration.where);
    }
  }
  return expressions;
}

export function bindingNames(step: Extract<Block['steps'][number], { kind: 'bind' }>): string[] {
  return step.bindings?.map((binding) => binding.name) ?? [step.name];
}

export function orderedModuleItems(
  container: Pick<ScriptProgram | ModuleDeclaration, 'body' | 'modules'>,
): (Block['steps'][number] | ModuleDeclaration)[] {
  return [...container.body.steps, ...(container.modules ?? [])].sort(
    (left, right) => left.from - right.from,
  );
}
export function walkExpression(node: Expression, visit: (node: Expression) => void) {
  visit(node);
  for (const child of expressionChildren(node)) walkExpression(child, visit);
}
export function thingTypes(program: ScriptProgram): Map<string, ScriptType> {
  return new Map(
    program.declarations
      .filter((item) => item.kind === 'thing')
      .map((item) => [
        item.name,
        item.fields[0]?.name === '*alias'
          ? item.fields[0].type
          : {
              name: item.name,
              fields: Object.fromEntries(item.fields.map((field) => [field.name, field.type])),
            },
      ]),
  );
}

export function sceneTypes(
  program: ScriptProgram,
  scene: SceneDeclaration,
): Map<string, ScriptType> {
  const graph = new ScriptModuleGraph(program);
  const owner = graph.declarations.get(scene) ?? graph.entry;
  const definitions = thingTypes({ ...program, declarations: owner.container.declarations });
  for (const [name, value] of definitions)
    definitions.set(name, graph.annotationType(value, owner));
  for (const symbol of graph.symbols.values())
    if (symbol.kind === 'type')
      definitions.set(symbol.id, graph.annotationType({ name: symbol.name }, symbol.scope));
  for (const [name, symbol] of owner.bindings) {
    const resolved = graph.resolve(symbol);
    if (resolved.kind === 'type') definitions.set(name, graph.annotationType({ name }, owner));
  }
  const locals = thingTypes({
    ...program,
    declarations: scene.items.filter((item) => item.kind === 'thing'),
  });
  for (const [name, value] of locals)
    definitions.set(name, graph.annotationType(value, owner, new Set(), locals));
  return definitions;
}

export function declarationDescriptors(
  program: ScriptProgram,
  onlyName?: string,
): Map<string, ScriptValue> {
  const types = thingTypes(program);
  const result = new Map<string, ScriptValue>();
  for (const declaration of program.declarations) {
    if (onlyName && declaration.name !== onlyName) continue;
    if (declaration.kind === 'thing') {
      const root = types.get(declaration.name)!;
      const definitions = new Map<string, ScriptType>([[declaration.name, root]]);
      const pending = [root];
      while (pending.length) {
        const value = pending.pop()!;
        for (const argument of value.args ?? []) pending.push(argument);
        pending.push(...Object.values(value.fields ?? {}));
        const definition = types.get(value.name);
        if (!definition || definitions.has(value.name)) continue;
        definitions.set(value.name, definition);
        pending.push(definition);
      }
      result.set(declaration.name, {
        $type: 'schema',
        name: declaration.name,
        fields: resolveType(root, types).fields ?? {},
        definitions: Object.fromEntries(definitions),
      } as unknown as ScriptValue);
    }
    if (declaration.kind === 'action' || declaration.kind === 'automation')
      result.set(declaration.name, {
        $type: declaration.kind,
        name: declaration.name,
        parameters: declaration.parameters.map((parameter) => ({
          name: parameter.name,
          type: parameter.type,
          optional: !!parameter.default,
        })),
      } as unknown as ScriptValue);
  }
  return result;
}
