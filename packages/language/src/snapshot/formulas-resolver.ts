import type { Page, Property } from './types';
import { hasHiddenPageRemoval } from './page-lifecycle';
import {
  FormulaBudget,
  FormulaError,
  type FormulaContext,
  type FormulaReference,
  type FormulaValue,
  type FormulaPage,
  type FormulaPerson,
} from './formulas-types';
import { assertFormulaKey, formulaNumber, formulaOwn, formulaRecord } from './formulas-values';
import { standardDateText } from './formulas-standard-dates';

const builtins = new Map([
  ['title', 'Title'],
  ['id', 'ID'],
  ['created_at', 'Created at'],
  ['updated_at', 'Updated at'],
  ['created_by', 'Created By'],
  ['updated_by', 'Edited By'],
]);
const builtinNames = new Map([
  ['Title', 'title'],
  ['Name', 'title'],
  ['ID', 'id'],
  ['Created time', 'created_at'],
  ['Created Time', 'created_at'],
  ['Created at', 'created_at'],
  ['Last edited time', 'updated_at'],
  ['Updated at', 'updated_at'],
  ['Created By', 'created_by'],
  ['Created by', 'created_by'],
  ['Edited By', 'updated_by'],
  ['Last edited by', 'updated_by'],
]);

interface FormulaField {
  page: Page;
  property?: Property;
  fieldId: string;
  label: string;
}

interface FormulaSchema {
  ids: Map<string, Property>;
  names: Map<string, Property | null>;
}

export interface ResolvedFormulaReference {
  label: string;
  fieldId: string;
  value: FormulaValue;
}

/** Scoped to one call: no viewer metadata or calculated values survive an evaluation. */
export class FormulaResolver {
  private pages = new Map<string, Page>();
  private children = new Map<string, Page[]>();
  private active = new Map<string, boolean>();
  private records = new Map<string, Page[]>();
  private fields = new Map<string, FormulaField>();
  private values = new Map<string, FormulaValue>();
  private schemas = new WeakMap<Property[], FormulaSchema>();
  private optionNames = new WeakMap<Property, Map<string, string>>();
  private people: Map<string, NonNullable<FormulaContext['people']>[number]>;

  constructor(
    private context: FormulaContext,
    private budget: FormulaBudget,
  ) {
    budget.use(context.pages.length);
    for (const page of context.pages) {
      this.pages.set(page.id, page);
      if (page.kind !== 'page' || !page.parent_id) continue;
      const children = this.children.get(page.parent_id);
      if (children) children.push(page);
      else this.children.set(page.parent_id, [page]);
    }
    budget.use(context.people?.length ?? 0);
    this.people = new Map(context.people?.map((person) => [person.id, person]));
  }

  private isActive(page: Page): boolean {
    const path = new Set<string>();
    let current: Page | undefined = page;
    let active = true;
    while (current) {
      this.budget.use();
      if (this.active.has(current.id)) {
        active = this.active.get(current.id)!;
        break;
      }
      if (
        path.has(current.id) ||
        current.workspace_id !== this.context.workspace.id ||
        current.archived_at ||
        current.deleted_at ||
        hasHiddenPageRemoval(current)
      ) {
        active = false;
        break;
      }
      path.add(current.id);
      current = current.parent_id ? this.pages.get(current.parent_id) : undefined;
    }
    for (const id of path) this.active.set(id, active);
    return active;
  }

  private page(ref: FormulaReference): Page {
    const { workspace } = this.context;
    if (
      ref.workspace !== 'workspace' &&
      ref.workspace !== workspace.slug &&
      ref.workspace !== workspace.id
    )
      throw new FormulaError('References must use the current workspace.', ref.from);
    const page = this.pages.get(ref.pageId);
    if (!page || !this.isActive(page))
      throw new FormulaError(
        'The referenced page is unavailable. Choose an active page you can access.',
        ref.from,
      );
    return page;
  }

  private schema(page: Page): Property[] {
    const parent = page.parent_id ? this.pages.get(page.parent_id) : undefined;
    const owner = page.kind === 'page' && parent?.kind === 'database' ? parent : page;
    if (!Array.isArray(owner.schema))
      throw new FormulaError('The referenced page schema is unavailable.');
    return owner.schema;
  }

  field(ref: FormulaReference): FormulaField {
    const page = this.page(ref);
    if (!ref.field) return { page, fieldId: '', label: this.budget.text(page.title || 'Untitled') };
    assertFormulaKey(ref.field);
    const key = `${page.id}\0${ref.property ? 'property' : 'field'}\0${ref.field}`;
    const cached = this.fields.get(key);
    if (cached) return cached;
    const builtin = ref.property ? undefined : builtins.get(ref.field);
    const property = builtin ? undefined : this.property(this.schema(page), ref);
    const name = builtin ?? property!.name;
    const field = {
      page,
      property,
      fieldId: property?.id ?? ref.field,
      label: this.budget.text(`${page.title || 'Untitled'} · ${name}`),
    };
    this.fields.set(key, field);
    return field;
  }

  private schemaIndex(schema: Property[]): FormulaSchema {
    const cached = this.schemas.get(schema);
    if (cached) return cached;
    this.budget.use(schema.length);
    const index: FormulaSchema = { ids: new Map(), names: new Map() };
    for (const property of schema) {
      // Exact IDs take precedence; duplicate names remain ambiguous.
      if (!index.ids.has(property.id)) index.ids.set(property.id, property);
      index.names.set(property.name, index.names.has(property.name) ? null : property);
    }
    this.schemas.set(schema, index);
    return index;
  }

  private property(schema: Property[], ref: FormulaReference): Property {
    const index = this.schemaIndex(schema);
    this.budget.use();
    const exact = index.ids.get(ref.field);
    if (exact) return exact;
    const match = index.names.get(ref.field);
    if (match === null)
      throw new FormulaError(
        `The field "${ref.field}" is ambiguous. Choose its field ID.`,
        ref.from,
      );
    if (!match)
      throw new FormulaError(
        `The field "${ref.field}" is unavailable. Choose a field from the current schema.`,
        ref.from,
      );
    return match;
  }

  private databaseRecords(database: Page): Page[] {
    const cached = this.records.get(database.id);
    if (cached) return cached;
    const children = this.children.get(database.id) ?? [];
    this.budget.use(children.length);
    // Preserve metadata order for every field, including missing values. Never sort per field.
    const records = children.filter((page) => this.isActive(page));
    this.budget.list(records.length);
    this.records.set(database.id, records);
    return records;
  }

  resolve(ref: FormulaReference): ResolvedFormulaReference {
    const field = this.field(ref);
    if (!ref.field) {
      const value =
        field.page.kind === 'database'
          ? this.databaseRecords(field.page).map((page) => this.handle(page))
          : this.handle(field.page);
      return { label: field.label, fieldId: '', value };
    }
    const key = `${field.page.id}\0${field.property ? 'property' : 'builtin'}\0${field.fieldId}`;
    if (!this.values.has(key)) {
      const options = this.options(field.property);
      const value =
        field.page.kind === 'database'
          ? this.databaseRecords(field.page).map((page) => this.value(page, field, options))
          : this.value(field.page, field, options);
      if (field.page.kind === 'database' && Array.isArray(value)) this.budget.columns.add(value);
      this.values.set(key, value);
    }
    return { label: field.label, fieldId: field.fieldId, value: this.values.get(key)! };
  }

  private options(property?: Property): Map<string, string> | undefined {
    if (!property || !['select', 'status', 'multiSelect'].includes(property.type)) return;
    const cached = this.optionNames.get(property);
    if (cached) return cached;
    const options = property.options ?? [];
    this.budget.use(options.length);
    const names = new Map(options.map((option) => [option.id, option.name]));
    this.optionNames.set(property, names);
    return names;
  }

  private value(page: Page, field: FormulaField, options?: Map<string, string>): FormulaValue {
    this.budget.use();
    const raw = field.property
      ? Object.hasOwn(page.properties, field.fieldId)
        ? page.properties[field.fieldId]
        : null
      : this.builtinValue(page, field.fieldId);
    if (
      field.property?.type === 'date' ||
      (!field.property && (field.fieldId === 'created_at' || field.fieldId === 'updated_at'))
    )
      return this.date(raw);
    if (field.property?.type === 'person') {
      const ids = Array.isArray(raw) ? raw : raw == null || raw === '' ? [] : [raw];
      this.budget.list(ids.length);
      return ids.map((id) => this.person(String(id)));
    }
    if (field.property?.type === 'relation') {
      const ids = Array.isArray(raw) ? raw : raw == null || raw === '' ? [] : [raw];
      this.budget.list(ids.length);
      return ids.flatMap((id) => {
        const target = typeof id === 'string' ? this.pages.get(id) : undefined;
        return target && this.isActive(target) ? [this.handle(target)] : [];
      });
    }
    if (!field.property && (field.fieldId === 'created_by' || field.fieldId === 'updated_by'))
      return this.person(String(raw));
    if (Array.isArray(raw)) {
      this.budget.list(raw.length);
      return raw.map((item) => this.scalar(item, options));
    }
    return this.scalar(raw, options);
  }

  private date(value: unknown): FormulaValue {
    if (value == null) return null;
    if (typeof value !== 'string')
      throw new FormulaError('A native date property must contain an ISO date or timestamp.');
    this.budget.text(value);
    if (!value.trim()) return null;
    return { $type: 'date', start: standardDateText(value, this.budget) };
  }

  private scalar(value: unknown, options?: Map<string, string>): FormulaValue {
    if (value == null) return null;
    if (typeof value === 'number') return formulaNumber(value);
    if (typeof value === 'boolean') return value;
    if (typeof value !== 'string')
      throw new FormulaError('A property contains an unsupported value.');
    if (!options) return this.budget.text(value);
    if (!value) return null;
    const name = options.get(value);
    if (name === undefined)
      throw new FormulaError('A selected option is unavailable. Update the source property.');
    return this.budget.text(name);
  }

  private builtinValue(page: Page, fieldId: string): string {
    switch (fieldId) {
      case 'title':
        return page.title;
      case 'id':
        return page.id;
      case 'created_at':
        return page.created_at;
      case 'updated_at':
        return page.updated_at;
      case 'created_by':
        return page.created_by;
      case 'updated_by':
        return page.updated_by;
      default:
        throw new FormulaError('Unknown built-in field.');
    }
  }

  private handle(page: Page): FormulaPage {
    this.budget.use();
    return { $type: 'page', id: this.budget.text(page.id) };
  }

  private person(id: string): FormulaPerson {
    this.budget.use();
    const person = this.people.get(id);
    return {
      $type: 'person',
      id: this.budget.text(id),
      name: this.budget.text(person?.name ?? ''),
      email: person?.email ? this.budget.text(person.email) : null,
    };
  }

  pageId(value: FormulaValue | undefined, fallback?: string): string {
    const id =
      value === undefined
        ? fallback
        : formulaRecord(value) && formulaOwn(value, '$type') === 'page'
          ? formulaOwn(value, 'id')
          : undefined;
    if (typeof id !== 'string')
      throw new FormulaError('This function needs a page or a current page context.');
    this.page({ workspace: 'workspace', pageId: id, field: '', from: 0, to: 0 });
    return id;
  }

  propertyField(pageId: string, name: string): FormulaField {
    assertFormulaKey(name);
    const ref = { workspace: 'workspace', pageId, field: name, from: 0, to: 0 };
    const page = this.page(ref);
    const schema = this.schemaIndex(this.schema(page));
    this.budget.use();
    const custom = schema.ids.has(name) || schema.names.has(name);
    return this.field({
      ...ref,
      field: custom ? name : (builtinNames.get(name) ?? name),
      property: custom,
    });
  }

  propertyValue(pageId: string, name: string): FormulaValue {
    const field = this.propertyField(pageId, name);
    return this.value(field.page, field, this.options(field.property));
  }

  member(pageId: string, name: string, property = false): FormulaValue {
    if (name === '$type') {
      this.pageId(undefined, pageId);
      return 'page';
    }
    const field = this.field({
      workspace: 'workspace',
      pageId,
      field: name,
      property,
      from: 0,
      to: 0,
    });
    return this.value(field.page, field, this.options(field.property));
  }

  personValue(value: FormulaValue, field: 'name' | 'email'): FormulaValue {
    if (value === null) return null;
    const id =
      formulaRecord(value) && formulaOwn(value, '$type') === 'person'
        ? formulaOwn(value, 'id')
        : undefined;
    if (typeof id !== 'string') throw new FormulaError(`${field}() needs a person value.`);
    return this.person(id)[field];
  }
}

export function resolveFormulaReference(
  ref: FormulaReference,
  context: FormulaContext,
): ResolvedFormulaReference {
  try {
    return new FormulaResolver(context, new FormulaBudget()).resolve(ref);
  } catch (error) {
    if (error instanceof FormulaError && error.position === undefined) error.position = ref.from;
    throw error;
  }
}
