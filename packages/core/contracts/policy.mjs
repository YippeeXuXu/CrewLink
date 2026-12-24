export const VisibilityScope = Object.freeze({ ROOM_PUBLIC: 'room_public', FILE_READ_REQUIRED: 'file_read_required', OWNER_ONLY: 'owner_only' });
export const ProjectFileGrant = Object.freeze({ CHAT_ONLY: 'chat_only', READ_ONLY: 'read_only', READ_AND_DELIVER: 'read_and_deliver' });
const grants = Object.values(ProjectFileGrant);
/** Capabilities are current, server-resolved grants: {roomIds, fileIds, fileGrant, isOwner}.
 * No wildcard or omitted-field authority. Each audience member participates in the intersection.
 * targetResource uses the same shape to express its access ceiling. */
function normalize(cap) {
  const ids = (v) => Array.isArray(v) ? [...new Set(v.filter(x => typeof x === 'string' && x.length > 0))] : [];
  return { roomIds: ids(cap?.roomIds), fileIds: ids(cap?.fileIds), fileGrant: grants.includes(cap?.fileGrant) ? cap.fileGrant : 'chat_only', isOwner: cap?.isOwner === true };
}
function intersect(caps) {
  const all = caps.map(normalize);
  const first = all[0] ?? normalize();
  const common = (key) => first[key].filter(id => all.every(cap => cap[key].includes(id)));
  return Object.freeze({ roomIds: Object.freeze(common('roomIds')), fileIds: Object.freeze(common('fileIds')), fileGrant: grants[Math.min(...all.map(cap => grants.indexOf(cap.fileGrant))) ] ?? 'chat_only', isOwner: all.length > 0 && all.every(cap => cap.isOwner) });
}
export function intersectCapabilities({ originRequester, actingEmployee, targetResource, audienceSet } = {}) {
  return intersect([originRequester, actingEmployee, targetResource, ...(Array.isArray(audienceSet) && audienceSet.length ? audienceSet : [undefined])]);
}
export function filterVisibleItems(items, effectiveCap) {
  const cap = normalize(effectiveCap);
  return items.filter(item => {
    if (!item || !cap.roomIds.includes(item.roomId)) return false;
    if (item.visibility === 'room_public') return true;
    if (item.visibility === 'owner_only') return cap.isOwner;
    if (item.visibility !== 'file_read_required' || cap.fileGrant === 'chat_only') return false;
    // Require provenance even for previously-read context, summaries, and memory.
    return Array.isArray(item.fileIds) && item.fileIds.length > 0 && item.fileIds.every(id => cap.fileIds.includes(id));
  });
}
export function deriveHandoffScope(parentScope, nextEmployeeCap) { return intersect([parentScope, nextEmployeeCap]); }
