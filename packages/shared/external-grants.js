// Project roles use the existing wire values. Older peers may still send
// participate or chat_only for a collaborating member.
export const DEFAULT_EXTERNAL_ACCESS = 'coordinate';
export const defaultFileGrants = Object.freeze({
  coordinate: 'read_and_deliver',
  read_only: 'read_only',
});
export const EXTERNAL_ACCESS_LEVELS = Object.freeze(Object.keys(defaultFileGrants));
export const EXTERNAL_ACCESS_VALUES = Object.freeze([...EXTERNAL_ACCESS_LEVELS, 'participate', 'chat_only']);
export function canonicalExternalAccess(level) {
  if (['coordinate', 'participate', 'chat_only', 'same_as_owner'].includes(level)) return 'coordinate';
  if (['read_only', 'view_only'].includes(level)) return 'read_only';
}
export const canPost = level => canonicalExternalAccess(level) === 'coordinate';
export const canAssign = canPost;
