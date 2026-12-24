import { createHash, createPublicKey } from 'node:crypto';

export class CrewLinkError extends Error {
  constructor(code, message = code) { super(message); this.name = 'CrewLinkError'; this.code = code; }
}
export const ACTOR_KINDS = Object.freeze(['local-owner', 'im-user', 'peer-human', 'peer-employee', 'local-employee']);
/** @typedef {{kind: 'local-owner'|'im-user'|'peer-human'|'peer-employee'|'local-employee', callerId: string, nodeId?: string, employeeId?: string}} ActorContext */
/** @typedef {{algorithm: 'Ed25519', nodeId: string, publicKey: string}} NodeIdentity */
const segment = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const fingerprint = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export function assertExplicitCaller(actor) {
  if (!actor || !ACTOR_KINDS.includes(actor.kind) || !segment(actor.callerId)
    || (actor.kind.startsWith('peer-') && !fingerprint(actor.nodeId))
    || (actor.kind.endsWith('-employee') && !segment(actor.employeeId))) {
    throw new CrewLinkError('auth/missing-identity');
  }
  return actor;
}
// Authentication must resolve this context in the trusted main process. Renderer claims are not authentication.
export function createNodeIdentity(publicKey) {
  const key = createPublicKey(publicKey);
  if (key.asymmetricKeyType !== 'ed25519') throw new CrewLinkError('auth/invalid-node-key');
  return Object.freeze({ algorithm: 'Ed25519', nodeId: createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex'), publicKey: key.export({ type: 'spki', format: 'pem' }).toString() });
}
export function formatPrincipalId({ kind, nodeId, employeeId }) {
  if (kind === 'local' && segment(employeeId)) return `local:${employeeId}`;
  if (kind === 'peer' && fingerprint(nodeId) && segment(employeeId)) return `peer:${nodeId}:${employeeId}`;
  if (kind === 'human' && fingerprint(nodeId)) return `human:${nodeId}`;
  throw new CrewLinkError('auth/invalid-principal');
}
export function parsePrincipalId(value) {
  if (typeof value !== 'string') throw new CrewLinkError('auth/invalid-principal');
  const [kind, a, b, ...rest] = value.split(':');
  const parsed = kind === 'local' ? { kind, employeeId: a } : kind === 'human' ? { kind, nodeId: a } : { kind, nodeId: a, employeeId: b };
  if (rest.length || formatPrincipalId(parsed) !== value) throw new CrewLinkError('auth/invalid-principal');
  return parsed;
}
