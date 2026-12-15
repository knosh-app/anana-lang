import type { Page } from './types';

/** A local move invalidates the old boundary hint without a metadata refresh. */
export function hasHiddenPageRemoval(page: Page): boolean {
  return !!(
    (page.parent_id && page.hidden_removal?.parent_id === page.parent_id) ||
    (page.teamspace_id && page.hidden_removal?.teamspace_id === page.teamspace_id)
  );
}

