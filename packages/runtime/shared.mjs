import { DatabaseSync } from 'node:sqlite';
import { assertExplicitCaller, CrewLinkError } from '../core/contracts/actor.mjs';

export { assertExplicitCaller, CrewLinkError };
export function requireOwner(actor) {
  assertExplicitCaller(actor);
  if (actor.kind !== 'local-owner') throw new CrewLinkError('auth/local-owner-required');
  return actor;
}
export function principalOf(actor) {
  assertExplicitCaller(actor);
  if (actor.kind === 'local-employee') return `local:${actor.employeeId}`;
  if (actor.kind === 'peer-employee') return `peer:${actor.nodeId}:${actor.employeeId}`;
  if (actor.kind === 'peer-human') return `human:${actor.nodeId}`;
  return `${actor.kind}:${actor.callerId}`;
}
export function openDatabase(filename) {
  const db = new DatabaseSync(filename);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  return db;
}
export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const result = fn(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}
export function id(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.:-]{1,256}$/.test(value)) throw new TypeError('Invalid identifier');
  return value;
}
export { FILE_TOOLS } from '../shared/employee-permissions.js';
