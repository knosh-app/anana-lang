import { expressionChildren } from './ast';
import { sceneBuiltinUiActions, sceneUiCatalogue } from './scene-catalogue';
import type {
  ActionDeclaration,
  Block,
  Effect,
  Expression,
  HostContract,
  SourceRange,
} from './types';

export interface EffectSummary {
  effects: Set<Effect>;
  capabilities: Set<string>;
  hostActions: Set<string>;
  uiActions: Set<string>;
  failures: Set<string>;
  reads: Set<string>;
  writes: { name: string; range: SourceRange }[];
  durableWaits: SourceRange[];
  jobs: SourceRange[];
  cycles: string[][];
  sceneOnly: { range: SourceRange; feature: string }[];
}
export interface EffectObservations {
  action?: (node: Expression) => ActionDeclaration | undefined;
  contract?: (node: Expression) => HostContract | undefined;
  sceneGlobal?: (node: Expression) => boolean;
  scenes?: boolean;
  formulaContext?: boolean;
}
export function hostCallName(name: string, method = false): string {
  if (!method) return name === 'database' ? 'document' : name;
  const aliases: Record<string, string> = {
    read: 'read_document',
    update: 'update_document',
    append: 'append_content',
    add: 'create_document',
    get_json: 'fetch_json',
    get_text: 'fetch_text',
    get_records: 'fetch_records',
    post: 'request_json',
  };
  return aliases[name] ?? name;
}
export function placeRoot(node: Expression): string | undefined {
  if (node.kind === 'variable') return node.name;
  if (node.kind === 'member' && !node.optional) return placeRoot(node.object);
}

/** Follows calls and defaults. Event attributes are deferred when checking a render. */
export function summarizeEffects(
  roots: readonly (Expression | Block)[],
  actions: ReadonlyMap<string, ActionDeclaration>,
  catalogue: ReadonlyMap<string, HostContract>,
  includeHandlers = true,
  observations: EffectObservations = {},
): EffectSummary {
  const result: EffectSummary = {
    effects: new Set(),
    capabilities: new Set(),
    hostActions: new Set(),
    uiActions: new Set(),
    failures: new Set(),
    reads: new Set(),
    writes: [],
    durableWaits: [],
    jobs: [],
    cycles: [],
    sceneOnly: [],
  };
  const addContract = (contract: HostContract, range: SourceRange) => {
    for (const effect of contract.effects) result.effects.add(effect);
    for (const capability of contract.capabilities) result.capabilities.add(capability);
    for (const failure of contract.failures) result.failures.add(failure);
    if (contract.effects.includes('ui')) result.sceneOnly.push({ range, feature: 'UI effects' });
    if (!contract.intrinsic && !contract.trigger) {
      if (contract.effects.includes('ui')) result.uiActions.add(contract.name);
      else result.hostActions.add(contract.name);
    }
  };
  const completed = new Set<ActionDeclaration>();
  const stack: ActionDeclaration[] = [];
  const visitAction = (declaration: ActionDeclaration): void => {
    if (stack.includes(declaration)) {
      result.cycles.push([...stack.map((action) => action.name), declaration.name]);
      return;
    }
    if (completed.has(declaration)) return;
    stack.push(declaration);
    const locals = new Set<string>();
    for (const parameter of declaration.parameters) {
      if (parameter.default) visit(parameter.default, locals);
      locals.add(parameter.name);
    }
    visit(declaration.body, locals);
    stack.pop();
    completed.add(declaration);
  };
  const visit = (node: Expression | Block, locals = new Set<string>()): void => {
    if (node.kind === 'block') {
      const bindings = new Set(locals);
      for (const step of node.steps) {
        if (step.kind === 'assign') {
          const name = placeRoot(step.target);
          if (name && !bindings.has(name)) result.writes.push({ name, range: step.target });
          visit(step.target, bindings);
        }
        if (
          'value' in step &&
          step.value &&
          !(step.kind === 'bind' && step.value.kind === 'lambda' && !includeHandlers)
        )
          visit(step.value, bindings);
        if (step.kind === 'bind')
          for (const name of step.bindings?.map((binding) => binding.name) ?? [step.name])
            bindings.add(name);
      }
      return;
    }
    if (node.kind === 'variable') {
      if (!locals.has(node.name)) result.reads.add(node.name);
      if (includeHandlers && !locals.has(node.name)) {
        const action = observations.action ? observations.action(node) : actions.get(node.name);
        if (action) visitAction(action);
      }
    }
    if (observations.sceneGlobal?.(node))
      result.sceneOnly.push({ range: node, feature: 'Scene context' });
    if (includeHandlers && node.kind === 'variable') {
      const contract = observations.contract?.(node);
      if (contract) addContract(contract, node);
    }
    if (node.kind === 'reference' && !observations.formulaContext) {
      const contract = catalogue.get('read_document');
      if (contract) addContract(contract, node);
    }
    if (node.kind === 'member') {
      const contract = observations.contract?.(node);
      if (contract && (includeHandlers || contract.name === 'discover_documents'))
        addContract(contract, node);
    }
    if (node.kind === 'wait') {
      result.effects.add('suspend');
      if (node.style === 'duration' || node.style === 'until') result.durableWaits.push(node);
      else result.sceneOnly.push({ range: node, feature: 'hot Job waits' });
    }
    if (node.kind === 'async') {
      result.jobs.push(node);
      result.sceneOnly.push({ range: node, feature: 'hot Jobs' });
    }
    if (
      node.kind === 'retry' &&
      node.args.some((argument) => argument.name === 'wait' || argument.name === 'delay')
    )
      result.durableWaits.push(node);
    if (node.kind === 'call') {
      const resolvedAction = observations.action?.(node);
      const resolvedContract = observations.contract?.(node);
      const declaration =
        resolvedAction ??
        (!observations.action && !node.method && !locals.has(node.name)
          ? actions.get(node.name)
          : undefined);
      if (declaration) visitAction(declaration);
      else if (resolvedContract || node.method || !locals.has(node.name)) {
        const name = hostCallName(node.name, !!node.method);
        const contract =
          resolvedContract ?? (!observations.contract ? catalogue.get(name) : undefined);
        if (contract) {
          addContract(contract, node);
          if (name === 'wait') result.durableWaits.push(node);
        }
        if (node.moduleExport === 'std.net.api' && !observations.formulaContext) {
          const fetch = catalogue.get('fetch_json');
          if (fetch) addContract(fetch, node);
        }
        if (node.method && node.name === 'reload') {
          result.effects.add('ui');
          result.sceneOnly.push({ range: node, feature: 'scene load reloads' });
        }
      }
    }
    if (node.kind === 'element') {
      result.sceneOnly.push({ range: node, feature: 'scene markup' });
      for (const attribute of node.attributes)
        if (includeHandlers || attribute.kind !== 'on') visit(attribute.value, locals);
      for (const child of node.children) if (child.kind !== 'markup_text') visit(child, locals);
      if (includeHandlers) {
        const effect = sceneBuiltinUiActions[node.resolvedTag ?? ''];
        if (effect) {
          const contract = sceneUiCatalogue.find((entry) => entry.name === effect);
          if (contract) addContract(contract, node);
        }
        if (
          ['Image', 'Avatar', 'Grid.Item'].includes(node.resolvedTag ?? '') &&
          node.attributes.some((attribute) => attribute.kind === 'prop' && attribute.name === 'src')
        ) {
          const contract = catalogue.get('fetch_text');
          if (contract) addContract(contract, node);
        }
      }
      return;
    }
    // Visiting blocks directly retains assignment effects hidden by expressionChildren.
    if (node.kind === 'lambda') {
      const bindings = new Set([...locals, ...node.parameters.map((parameter) => parameter.name)]);
      visit(node.body, bindings);
      return;
    }
    if (node.kind === 'async') {
      visit(node.body, locals);
      return;
    }
    if (node.kind === 'if') {
      visit(node.condition, locals);
      visit(node.yes, locals);
      if (node.no) visit(node.no, locals);
      return;
    }
    if (node.kind === 'try') {
      visit(node.body, locals);
      const bindings = new Set(locals);
      if (node.name) bindings.add(node.name);
      visit(node.handler, bindings);
      return;
    }
    if (node.kind === 'for') {
      visit(node.collection, locals);
      visit(node.body, new Set([...locals, ...node.names]));
      return;
    }
    if (node.kind === 'repeat' || node.kind === 'retry') {
      for (const argument of node.args) visit(argument.value, locals);
      visit(node.body, locals);
      return;
    }
    for (const child of expressionChildren(node)) visit(child, locals);
  };
  for (const root of roots) visit(root);
  return result;
}
