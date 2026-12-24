// New invitations derive file capabilities from the selected project role.
// Keep old grants distinct until the project owner explicitly selects a role.
export const defaultFileGrants = Object.freeze({
  read_only: 'read_only',
  participate: 'read_and_deliver',
  coordinate: 'read_and_deliver',
});
export const EXTERNAL_ACCESS_LEVELS = Object.freeze(Object.keys(defaultFileGrants));
export const canPost = level => ['participate', 'coordinate', 'chat_only', 'same_as_owner'].includes(level);
export const canAssign = level => ['coordinate', 'same_as_owner'].includes(level);
