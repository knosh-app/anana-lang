export type Access = 'full' | 'edit' | 'comment' | 'view';
export type WorkspaceRole = 'owner' | 'admin' | 'member' | 'guest';
export type Visibility = 'private' | 'workspace' | 'teamspace' | 'inherit';
export type PropertyType =
  | 'text'
  | 'number'
  | 'select'
  | 'multiSelect'
  | 'status'
  | 'date'
  | 'person'
  | 'checkbox'
  | 'url'
  | 'email'
  | 'relation';
export type PropertyValue = string | number | boolean | string[] | null;

export interface PropertyOption {
  id: string;
  name: string;
  color: string;
}
export interface Property {
  id: string;
  name: string;
  type: PropertyType;
  options?: PropertyOption[];
  width?: number;
  databaseId?: string;
}
export interface DatabaseFilter {
  property: string;
  operator: 'is' | 'isNot' | 'contains' | 'isEmpty' | 'isNotEmpty' | 'before' | 'after';
  value: string;
}
export interface DatabaseView {
  id: string;
  name: string;
  type: 'table' | 'board' | 'gallery' | 'list' | 'calendar' | 'feed' | 'timeline';
  filters?: DatabaseFilter[];
  sort?: { property: string; direction: 'asc' | 'desc' };
  groupBy?: string;
  hiddenProperties?: string[];
  propertyOrder?: string[];
  /** Feed's custom date or Timeline's start date. Date properties store YYYY-MM-DD. */
  dateProperty?: string;
  /** Optional inclusive end date for Timeline; an empty value is a single-day record. */
  endDateProperty?: string;
  feedDate?: 'created' | 'updated';
  feedDirection?: 'asc' | 'desc';
  timelineScale?: 'week' | 'month' | 'quarter';
}
export interface PageSettings {
  /** Managed by page mutations. Missing ownership protects legacy icons. */
  iconSource?: 'automatic' | 'manual';
  /** Server-owned fence for one title inference; clients cannot reset ownership. */
  iconRevision?: string;
  presentation?: boolean;
  diagram?: boolean;
  canvas?: boolean;
  /** An ordinary page used as the canonical source of reusable content. */
  reusable?: boolean;
  font?: 'sans' | 'serif' | 'mono';
  fullWidth?: boolean;
  smallText?: boolean;
  /** Hides the large page icon and cover in page views; both stay saved. */
  hideDistractions?: boolean;
}
export interface Page {
  id: string;
  workspace_id: string;
  parent_id: string | null;
  teamspace_id: string | null;
  title: string;
  icon: string;
  cover: string;
  kind: 'page' | 'database';
  visibility: Visibility;
  owner_id: string;
  created_by: string;
  updated_by: string;
  position: number;
  properties: Record<string, PropertyValue>;
  schema: Property[];
  views: DatabaseView[];
  settings: PageSettings;
  public_token: string | null;
  locked: boolean;
  archived_at: string | null;
  deleted_at: string | null;
  /** Read-only removal facts outside the visible bootstrap graph, bound to existing relationships. */
  hidden_removal?: { parent_id?: string; teamspace_id?: string };
  created_at: string;
  updated_at: string;
  access: Access;
  favorite: boolean;
}
export interface PersonSummary {
  id: string;
  name: string;
  username: string;
  email: string | null;
  account_type: 'person' | 'agent';
  avatar_url: string;
  color: string;
}
