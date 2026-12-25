import { CrewLinkError, principalOf } from './shared.mjs';
import { defaultFileGrants, EXTERNAL_ACCESS_LEVELS, EXTERNAL_ACCESS_VALUES, canonicalExternalAccess } from '../shared/external-grants.js';

export { employeePolicy, projectPolicy, migratePermission, limitEmployeePolicy } from '../shared/employee-permissions.js';
export { EXTERNAL_ACCESS_LEVELS };

export function ownerRequest(ctx) {
  return ctx.actor?.kind === 'local-owner' && !ctx.delegationId && !ctx.autoHandoff && !ctx.foreignSource
    && !(ctx.hops > 0) && typeof ctx.ownerTask === 'string' && Boolean(ctx.ownerTask.trim());
}
// Only a formal relay from an owner in their own active project can use
// workspace tools. The engine rechecks membership, audience and origin grants.
export function internalProjectDelegation(ctx, services) {
  if (services.external !== false || ctx.externalOrigin || !ctx.projectId || ctx.foreignSource || ctx.actor?.kind !== 'local-owner'
      || typeof ctx.delegationId !== 'string' || !ctx.delegationId.trim()
      || typeof ctx.ownerTask !== 'string' || !ctx.ownerTask.trim()) return false;
  const project = services.store.getProject(ctx.projectId);
  return project?.status === 'active' && !project.joinedLinkId
    && project.ownerPrincipalId === principalOf(ctx.actor);
}
export function delegatedProjectTask(ctx, services) {
  return internalProjectDelegation(ctx,services) && Boolean(services.store.getProject(ctx.projectId).localDir);
}
export function directOwnerTask(ctx, external) {
  return external === false && !ctx.delegated && ownerRequest(ctx);
}
// A private steward handoff carries the owner's original text. The steward's
// generated instructions may narrow it, never supply additional local roots.
export function delegatedPrivateTask(ctx, services) {
  return services.external === false && !ctx.projectId && !ctx.inbox && !(ctx.hops > 0) &&
    (ctx.delegated === true || (typeof ctx.delegationId === 'string' && Boolean(ctx.delegationId.trim()))) &&
    !ctx.externalOrigin && !ctx.foreignSource && !ctx.autoHandoff && ctx.actor?.kind === 'local-owner' &&
    typeof ctx.ownerTask === 'string' && Boolean(ctx.ownerTask.trim());
}
export function automaticPublicRead(policy) {
  return policy.approval === 'never' || policy.reviewer === 'auto_review';
}
export function unrestrictedHost(ctx, services) {
  // A steward kickoff also has a delegationId, but only a formal inbox carries
  // a verified assignment. Never promote a result with uncertain side effects.
  if (ctx.delegationReadOnly || ctx.externalOrigin) return false;
  if (!directOwnerTask(ctx, services.external) &&
      !(ctx.inbox && ctx.inbox.id === ctx.delegationId && delegatedProjectTask(ctx, services))) return false;
  const policy = services.store.effectiveEmployeePolicy(ctx.employeeId, ctx.projectId);
  return policy.sandbox === 'danger_full_access' && policy.approval === 'never';
}
// A shared room grants no extra roots, even when the owner names a local path.
export function ownerProjectTask(ctx, project) {
  return ownerRequest(ctx) && ctx.projectId && project?.status === 'active' && Boolean(project.localDir)
    && !project.joinedLinkId && project.ownerPrincipalId === principalOf(ctx.actor);
}
export function actingEmployeeId(actor, employeeId) {
  if (actor.kind !== 'local-employee') return employeeId;
  if (employeeId && employeeId !== actor.employeeId) throw new CrewLinkError('auth/file-access-denied');
  return actor.employeeId;
}
export function fileDecision(policy, operation, actor, cap) {
  if (operation === 'sensitive_read') return 'allow';
  const collaborator = ['peer-human','peer-employee'].includes(actor.kind) && cap?.canInvokeEmployees && cap.fileGrant === 'read_and_deliver';
  if (operation === 'file_delivery' && (collaborator || ['local-owner', 'local-employee'].includes(actor.kind))
      && ['workspace_write','danger_full_access'].includes(policy?.sandbox)) return 'allow';
  return 'ask';
}
export function normalizeExternalGrant(grant = {}) {
  const allowExternalDownload = grant.allowExternalDownload === true;
  // `read_only` was also the legacy alias for `view_only`. A legacy grant
  // could carry `fileGrant: 'chat_only'` (or its alias `chat`) and therefore
  // had no project-file read access. Preserve that ceiling until the owner
  // explicitly selects a new preset.
  const legacyReadOnly = grant.accessLevel === 'read_only'
    && ['chat', 'chat_only'].includes(grant.fileGrant);

  const privateChat = grant.kind === 'peer_dm' && grant.accessLevel === 'chat_only';
  if (EXTERNAL_ACCESS_VALUES.includes(grant.accessLevel) && !legacyReadOnly && !privateChat) {
    const accessLevel = canonicalExternalAccess(grant.accessLevel);
    return { accessLevel, fileGrant: defaultFileGrants[accessLevel], allowExternalDownload };
  }
  // Keep separately restricted legacy file grants independent of project role aliases.
  const raw = grant.accessLevel ?? grant.fileGrant ?? 'view_only';
  const accessLevel = { read: 'view_only', chat: 'chat_only', collaborate: 'same_as_owner',
    read_only: 'view_only', read_and_deliver: 'same_as_owner' }[raw] ?? raw;
  const legacy = { chat_only: 'chat_only', view_only: 'read_only', same_as_owner: 'read_and_deliver' };
  if (!Object.hasOwn(legacy, accessLevel)) throw new CrewLinkError('auth/invalid-external-access');
  const fileGrant = { read: 'read_only', chat: 'chat_only', collaborate: 'read_and_deliver' }[grant.fileGrant]
    ?? grant.fileGrant ?? (grant.accessLevel ? legacy[accessLevel] : 'chat_only');
  if (!['chat_only', 'read_only', 'read_and_deliver'].includes(fileGrant)) throw new TypeError('Invalid file grant');
  if (grant.kind !== 'peer_dm' && accessLevel === 'chat_only') return {accessLevel:'coordinate',fileGrant:'read_and_deliver',allowExternalDownload};
  return { accessLevel, fileGrant: accessLevel === 'same_as_owner' || fileGrant === 'chat_only' ? fileGrant : 'read_only', allowExternalDownload };
}
export function patchExternalGrant(current, patch) {
  const level = patch.accessLevel ?? current?.accessLevel ?? 'read_only';
  const changed = level !== current?.accessLevel;
  return normalizeExternalGrant({ ...current, ...(changed && { fileGrant: undefined }), ...patch, accessLevel: level });
}
