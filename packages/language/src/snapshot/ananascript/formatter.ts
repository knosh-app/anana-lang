import { parseScript } from './parser';
import type {
  Argument,
  Block,
  Declaration,
  Expression,
  ModuleDeclaration,
  SceneItem,
  SceneModifier,
  ScriptProgram,
  ScriptSourceInput,
  ScriptType,
  Step,
} from './types';
import { typeSource } from './type-resolution';

/** Reprint a script in one consistent layout. Comments are not preserved. */
export function formatScript(source: ScriptSourceInput | ScriptProgram): string {
  const program = typeof source === 'object' && 'kind' in source ? source : parseScript(source);
  const printed =
    printProgram(program)
      .replace(/\n{3,}/g, '\n\n')
      .trim() + '\n';
  if (program.sourceSet) {
    const sourceSet = program.sourceSet;
    parseScript({ ...sourceSet, files: { ...sourceSet.files, [sourceSet.entry]: printed } });
  } else parseScript(printed);
  return printed;
}

function printProgram(program: ScriptProgram | ModuleDeclaration): string {
  const parts = [...program.declarations, ...(program.modules ?? []), ...program.body.steps]
    .sort((left, right) => left.from - right.from)
    .map((item) => {
      if (item.kind === 'module') {
        const body = printProgram(item)
          .split('\n')
          .map((line) => `  ${line}`)
          .join('\n');
        return `${item.exported ? 'export ' : ''}module ${item.name} {\n${body}\n}`;
      }
      if (['thing', 'action', 'automation', 'scene', 'component'].includes(item.kind))
        return printDeclaration(item as Declaration);
      return printStep(item as Step, 0);
    });
  return parts.filter(Boolean).join('\n\n');
}

function printDeclaration(declaration: Declaration): string {
  if (declaration.kind === 'scene') {
    const parameters = declaration.parameters.map(printParam).join(', ');
    const trigger = declaration.trigger ? ` on ${printExpr(declaration.trigger.source)}` : '';
    const items = declaration.items.map((item) => `  ${printSceneItem(item)}`).join('\n\n');
    return `scene ${declaration.name}(${parameters})${trigger} {\n${items}\n}`;
  }
  if (declaration.kind === 'component') {
    const parameters = declaration.parameters
      .map(
        (parameter) =>
          `${parameter.mode === 'value' ? '' : `${parameter.mode} `}${printParam(parameter)}`,
      )
      .join(', ');
    const accepts = declaration.acceptsChildren
      ? ` accepts children: ${typeSource(declaration.acceptsChildren)}`
      : '';
    return `component ${declaration.name}(${parameters})${accepts} ${printBlock(declaration.body, 0)}`;
  }
  if (declaration.kind === 'thing') {
    if (declaration.fields[0]?.name === '*alias')
      return `type ${declaration.name} = ${typeSource(declaration.fields[0].type)}`;
    const fields = declaration.fields
      .map(
        (field) =>
          `  ${field.name}: ${typeSource(field.type)}${field.default ? ` = ${printExpr(field.default)}` : ''}`,
      )
      .join(',\n');
    return `type ${declaration.name} {\n${fields}\n}`;
  }
  if (declaration.kind === 'action') {
    const output = declaration.output ? `: ${typeSource(declaration.output)}` : '';
    return `action ${declaration.name}(${declaration.parameters.map(printParam).join(', ')})${output} ${printBlock(declaration.body, 0)}`;
  }
  const params = declaration.parameters.length
    ? `(${declaration.parameters.map(printParam).join(', ')})`
    : '';
  const activation = declaration.activation?.length
    ? ` with activation(${printArgs(declaration.activation)})`
    : '';
  const where = declaration.where ? ` where ${printExpr(declaration.where)}` : '';
  return `automation ${declaration.name}${params}${activation}\n  on ${printExpr(declaration.trigger.source)}${where} ${printBlock(declaration.body, 0)}`;
}

function printModifiers(modifiers: SceneModifier[]): string {
  if (!modifiers.length) return '';
  return ` with ${modifiers.map((modifier) => `${modifier.name}${modifier.args.length ? `(${printArgs(modifier.args)})` : ''}`).join(', ')}`;
}
function printSceneItem(item: SceneItem): string {
  if (item.kind === 'state')
    return `state ${item.name}: ${typeSource(item.type)}${item.initial ? ` = ${printExpr(item.initial, 1)}` : ''}${printModifiers(item.modifiers)}`;
  if (item.kind === 'load')
    return `load ${item.name}${item.type ? `: ${typeSource(item.type)}` : ''} = ${printExpr(item.value, 1)}${printModifiers(item.modifiers)}`;
  if (item.kind === 'view') return `view ${printBlock(item.body, 1)}`;
  if (item.kind === 'hook')
    return `on ${item.phase}${item.interval ? `(${printExpr(item.interval)})` : ''} ${printBlock(item.body, 1)}`;
  return printDeclaration(item).replace(/\n/g, '\n  ');
}

function printParam(parameter: { name: string; type: ScriptType; default?: Expression }): string {
  return `${parameter.name}: ${typeSource(parameter.type)}${parameter.default ? ` = ${printExpr(parameter.default)}` : ''}`;
}

function printBlock(block: Block, indent: number): string {
  if (!block.steps.length) return '{}';
  const pad = '  '.repeat(indent + 1);
  const steps = block.steps.map((step) => `${pad}${printStep(step, indent + 1)}`).join('\n');
  return `{\n${steps}\n${'  '.repeat(indent)}}`;
}

function printStep(step: Step, indent: number): string {
  if (step.kind === 'bind')
    return `let ${step.bindings ? `{ ${step.bindings.map((binding) => (binding.property === binding.name ? binding.name : `${binding.property}: ${binding.name}`)).join(', ')} }` : step.name}${step.type ? `: ${typeSource(step.type)}` : ''} = ${printExpr(step.value)}`;
  if (step.kind === 'assign') return `${printExpr(step.target)} = ${printExpr(step.value)}`;
  if (step.kind === 'return') return step.value ? `return ${printExpr(step.value)}` : 'return';
  if (step.kind === 'fail') return `fail ${printExpr(step.value)}`;
  if (step.kind === 'stop' || step.kind === 'skip' || step.kind === 'break') return step.kind;
  return printExpr(step.value, indent);
}

// Match parser.ts: not binds below comparisons, and comparisons do not chain.
const binaryPrecedence: Record<string, number> = {
  or: 1,
  and: 2,
  '==': 4,
  '!=': 4,
  '<': 4,
  '<=': 4,
  '>': 4,
  '>=': 4,
  '??': 5,
  '+': 6,
  '-': 6,
  '*': 7,
  '/': 7,
  '%': 7,
};

function precedence(node: Expression): number {
  if (node.kind === 'binary') return binaryPrecedence[node.operator] ?? 0;
  if (node.kind === 'is') return 4;
  if (node.kind === 'unary') return node.operator === 'not' ? 3 : 8;
  if (node.kind === 'lambda' || node.kind === 'if' || node.kind === 'async') return 0;
  return 9;
}

function printOperand(node: Expression, minimum: number, indent: number): string {
  const text = printExpr(node, indent);
  return precedence(node) < minimum ? `(${text})` : text;
}

/** Use only escapes understood by parser.ts; other control characters remain literal. */
function quoteText(value: string): string {
  const escapes: Record<string, string> = {
    '"': '\\"', '\\': '\\\\', '\b': '\\b', '\f': '\\f',
    '\n': '\\n', '\r': '\\r', '\t': '\\t', '{': '{{', '}': '}}',
  };
  return `"${value.replace(/["\\\b\f\n\r\t{}]/g, (character) => escapes[character]!)}"`;
}

function printExpr(node: Expression, indent = 0): string {
  switch (node.kind) {
    case 'import':
      return `@import(${quoteText(node.specifier)})`;
    case 'element': {
      const tag = node.tag ?? '';
      const attributes = node.attributes.map((attribute) => {
        const name =
          attribute.kind === 'prop' ? attribute.name : `${attribute.kind}:${attribute.name}`;
        if (
          attribute.kind === 'prop' &&
          attribute.value.kind === 'literal' &&
          attribute.value.value === true
        )
          return name;
        return `${name}={${printExpr(attribute.value, indent)}}`;
      });
      const head = `<${tag}${attributes.length ? ` ${attributes.join(' ')}` : ''}`;
      if (!node.children.length && node.tag) return `${head} />`;
      const inlineText = node.children.some((child) => child.kind === 'markup_text' && child.text.length > 0);
      const children = node.children.map((child) => {
        if (child.kind === 'markup_text')
          return child.text.replace(/\{/g, '{{').replace(/\}/g, '}}');
        if (child.kind === 'element') return printExpr(child, indent + 1);
        return `{${printExpr(child, indent + 1)}}`;
      });
      if (inlineText) return `${head}>${children.join('')}</${tag}>`;
      const pad = '  '.repeat(indent + 1);
      return `${head}>\n${children.map((child) => `${pad}${child}`).join('\n')}\n${'  '.repeat(indent)}</${tag}>`;
    }
    case 'literal':
      if (node.format === 'empty' || node.value === null) return 'empty';
      if (node.format === 'time') return String(node.value);
      if (typeof node.value === 'string' && node.format !== 'number')
        return quoteText(node.value);
      return String(node.value);
    case 'variable':
      return node.name === '.' ? '.' : node.name;
    case 'reference':
      return node.reference.field
        ? `$${node.reference.workspace}.${node.reference.pageId}${node.reference.property ? `[${JSON.stringify(node.reference.field)}]` : `.${node.reference.field}`}`
        : `$${node.reference.workspace}.${node.reference.pageId}`;
    case 'array':
      return `[${node.items.map((item) => printExpr(item)).join(', ')}]`;
    case 'object':
      return `{ ${node.entries.map((entry) => `${entry.key}: ${printExpr(entry.value)}`).join(', ')} }`;
    case 'member': {
      const key =
        node.key.kind === 'literal' && typeof node.key.value === 'string' && !node.property
          ? `.${node.key.value}`
          : `[${printExpr(node.key)}]`;
      let object = printOperand(node.object, 9, indent);
      if (object === '.' && !node.property && !node.optional) object = '';
      return `${object}${node.optional ? '?' : ''}${key}`;
    }
    case 'unary':
      return `${node.operator === 'not' ? 'not ' : node.operator}${printOperand(node.value, precedence(node), indent)}`;
    case 'binary': {
      const rank = precedence(node);
      const leftMinimum = rank === 4 ? rank + 1 : rank;
      const left = printOperand(node.left, leftMinimum, indent);
      const right = printOperand(node.right, rank + 1, indent);
      return `${left} ${node.operator} ${right}`;
    }
    case 'is': {
      const test = node.test === 'empty' || node.test === 'set' ? node.test : typeSource(node.test);
      return `${printOperand(node.value, 5, indent)} is ${node.negated ? 'not ' : ''}${test}`;
    }
    case 'call': {
      const explicitArgs = node.method ? node.args.slice(1) : node.args;
      const args = printArgs(explicitArgs);
      if (node.callee) return `${printOperand(node.callee, 9, indent)}(${args})`;
      if (node.method && node.args[0]) {
        const receiver = printOperand(node.args[0].value, 9, indent);
        return `${receiver === '.' ? '' : receiver}.${node.name}(${args})`;
      }
      return `${node.name}(${args})`;
    }
    case 'if': {
      const yes = printBlock(node.yes, indent);
      const no = !node.no
        ? ''
        : node.no.kind === 'block'
          ? ` else ${printBlock(node.no, indent)}`
          : ` else ${printExpr(node.no, indent)}`;
      return `if ${printExpr(node.condition)} ${yes}${no}`;
    }
    case 'for':
      return `for ${node.names.join(', ')} in ${printExpr(node.collection)} ${printBlock(node.body, indent)}`;
    case 'repeat':
      return `repeat ${printExpr(node.args[0]!.value)} ${printBlock(node.body, indent)}`;
    case 'try':
      return `try ${printBlock(node.body, indent)} catch${node.name ? ` ${node.name}` : ''} ${printBlock(node.handler, indent)}`;
    case 'retry':
      return `retry(${printArgs(node.args)}) ${printBlock(node.body, indent)}`;
    case 'wait': {
      const target =
        node.style === 'until'
          ? `until ${printExpr(node.target)}`
          : node.style === 'duration'
            ? printExpr(node.target)
            : `for ${node.style === 'job' ? '' : `${node.style} `}${printExpr(node.target)}`;
      return `wait ${target}${node.limit ? ` up to ${printExpr(node.limit)}` : ''}`;
    }
    case 'lambda': {
      const params = node.parameters
        .map(
          (parameter) =>
            `${parameter.name}${parameter.type ? `: ${typeSource(parameter.type)}` : ''}`,
        )
        .join(', ');
      const head =
        node.parameters.length === 1 && !node.parameters[0]?.type ? params : `(${params})`;
      const body =
        node.body.kind === 'block' ? printBlock(node.body, indent) : printExpr(node.body);
      return `${head} => ${body}`;
    }
    case 'async':
      return `async ${node.body.kind === 'block' ? printBlock(node.body, indent) : printExpr(node.body)}`;
    default:
      return '';
  }
}

function printArgs(args: Argument[]): string {
  return args
    .map((arg) => (arg.name ? `${arg.name}: ${printExpr(arg.value)}` : printExpr(arg.value)))
    .join(', ');
}
