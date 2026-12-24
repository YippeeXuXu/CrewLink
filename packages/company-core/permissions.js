// The five permission names, in the order the product shows them (PRD §13 ①–⑤).
//
// No imports on purpose: the browser half of the plugin reads this same list for the
// grant pills, and `access.js` next to it pulls the Node store in. `access.js` re-exports
// both names, so the company layer still has one source of truth.
export const PERMISSIONS = ['view', 'dispatch', 'accept', 'configure', 'members']

export const DEFAULT_PERMISSIONS = ['view']
