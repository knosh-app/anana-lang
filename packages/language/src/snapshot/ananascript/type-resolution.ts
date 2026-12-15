import { FormulaError } from '../formulas-types';
import type { ScriptType } from './types';

const canonicalTypeNames = new Map([
  ['String', 'Text'],
  ['Integer', 'Number'],
  ['Decimal', 'Number'],
  ['Percentage', 'Percent'],
  ['DocumentRef', 'Document'],
]);

export function typeText(value: ScriptType): string {
  return renderType(value, false);
}

/** Reprint annotations without replacing authored names with diagnostic aliases. */
export function typeSource(value: ScriptType): string {
  return renderType(value, true);
}

function renderType(value: ScriptType, preserveNames: boolean): string {
  const render = (item: ScriptType) => renderType(item, preserveNames);
  if (value.name === 'Action' && value.parameters)
    return `(${value.parameters.map(render).join(', ')}) => ${render(value.args?.[0] ?? { name: 'Unit' })}`;
  if (value.name === 'Record' && value.fields)
    return `{ ${Object.entries(value.fields)
      .map(([name, field]) => `${name}: ${render(field)}`)
      .join(', ')} }`;
  if (value.name === 'Literal') return JSON.stringify(value.literal);
  if (value.name === 'Optional' && value.args?.[0]) {
    const item = value.args[0];
    if (item.name === 'Union' || item.name === 'Action') return `Optional<${render(item)}>`;
    return `${render(item)}?`;
  }
  if (value.name === 'Union') return (value.args ?? []).map(render).join(' | ');
  if (value.name === 'Percent') return 'Percent';
  const name =
    !preserveNames && value.name === 'Percentage'
      ? 'Percent'
      : !preserveNames && value.name === 'DocumentRef'
        ? 'Document'
        : value.name;
  return `${name}${value.args?.length ? `<${value.args.map(render).join(', ')}>` : ''}`;
}

/** Resolve aliases eagerly, but leave record fields lazy to support recursive shapes. */
export function resolveType(
  value: ScriptType,
  types: ReadonlyMap<string, ScriptType>,
  resolving = new Set<string>(),
): ScriptType {
  const definition = types.get(value.name);
  if (definition && !definition.fields) {
    if (resolving.has(value.name))
      throw new FormulaError(`Type alias ${value.name} refers back to itself.`);
    return resolveType(definition, types, new Set([...resolving, value.name]));
  }
  const resolved = { ...value, name: canonicalTypeNames.get(value.name) ?? value.name };
  if (definition?.fields) return { ...resolved, fields: value.fields ?? definition.fields };
  if (value.args)
    return {
      ...resolved,
      args: value.args.map((argument) => resolveType(argument, types, resolving)),
      ...(value.parameters
        ? {
            parameters: value.parameters.map((parameter) =>
              resolveType(parameter, types, resolving),
            ),
          }
        : {}),
    };
  return resolved;
}
