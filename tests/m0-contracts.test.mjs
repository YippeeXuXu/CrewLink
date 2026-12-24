import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import {
  assertExplicitCaller, CrewLinkError, createNodeIdentity, formatPrincipalId, parsePrincipalId,
  intersectCapabilities, filterVisibleItems, deriveHandoffScope, SqliteRunLedger,
  computeRunId, RUN_STATUSES, TOOL_IDEMPOTENCY, ProjectFileAuthSerializer,
  validateRelativeDeliverablePath, validateUsageAttempt, USAGE_STATUSES,
  MAX_ZIP_ENTRIES, MAX_ZIP_ENTRY_BYTES, MAX_ZIP_TOTAL_BYTES, MAX_PNG_DIMENSION,
  MAX_PNG_PIXELS, WORKER_MAX_RSS_BYTES, WORKER_TIMEOUT_MS, MAX_CONCURRENT_PARSES,
} from '../packages/core/contracts/index.mjs';

const fingerprint = 'a'.repeat(64);
const input = { roomId: 'room-1', triggerMessageId: 'msg-1', employeePrincipalId: 'local:employee-1' };
const cap = (overrides = {}) => ({ roomIds: ['room-1'], fileIds: ['f1', 'f2'], fileGrant: 'read_and_deliver', isOwner: true, ...overrides });
const intersection = (audienceSet, overrides = {}) => intersectCapabilities({ originRequester: cap(), actingEmployee: cap(), targetResource: cap(), audienceSet, ...overrides });
function directory(t) { const dir = mkdtempSync(join(tmpdir(), 'crewlink-m0-contracts-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; }
function ledger(t, file) { const value = new SqliteRunLedger(file); t.after(() => value.close()); return value; }
const code = expected => error => error instanceof CrewLinkError && error.code === expected;

test('caller is fail-closed for missing, malformed, and unrecognized identities', () => {
  for (const actor of [undefined, null, {}, { kind: 'local-owner' }, { kind: 'owner', callerId: 'me' }, { kind: 'local-owner', callerId: '' }, { kind: 'local-owner', callerId: '../me' }, { kind: 'peer-human', callerId: 'p', nodeId: 'invalid' }, { kind: 'local-employee', callerId: 'e' }]) assert.throws(() => assertExplicitCaller(actor), code('auth/missing-identity'));
});
test('all five explicit caller variants are accepted without owner coercion', () => {
  for (const actor of [
    { kind: 'local-owner', callerId: 'me' }, { kind: 'im-user', callerId: 'im-1' },
    { kind: 'peer-human', callerId: 'p', nodeId: fingerprint },
    { kind: 'peer-employee', callerId: 'p', nodeId: fingerprint, employeeId: 'e' },
    { kind: 'local-employee', callerId: 'e', employeeId: 'e' },
  ]) assert.equal(assertExplicitCaller(actor), actor);
});
test('principal ids roundtrip and reject ambiguous or forged segments', () => {
  for (const principal of [{ kind: 'local', employeeId: 'e-1' }, { kind: 'peer', nodeId: fingerprint, employeeId: 'e-1' }, { kind: 'human', nodeId: fingerprint }]) assert.deepEqual(parsePrincipalId(formatPrincipalId(principal)), principal);
  for (const value of ['', 'local:', 'local:e:extra', `human:${fingerprint}:extra`, 'peer:fake:e', 'local:../e', null]) assert.throws(() => parsePrincipalId(value));
});
test('node identity is a deterministic Ed25519 public key fingerprint', () => {
  const { publicKey } = generateKeyPairSync('ed25519');
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  assert.deepEqual(createNodeIdentity(pem), createNodeIdentity(pem));
  assert.match(createNodeIdentity(pem).nodeId, /^[a-f0-9]{64}$/);
  const { publicKey: other } = generateKeyPairSync('ed25519');
  assert.notEqual(createNodeIdentity(pem).nodeId, createNodeIdentity(other.export({ type: 'spki', format: 'pem' })).nodeId);
  const { publicKey: ec } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  assert.throws(() => createNodeIdentity(ec.export({ type: 'spki', format: 'pem' })), code('auth/invalid-node-key'));
});
test('each of the four dimensions can reduce effective permissions', () => {
  for (const dimension of ['originRequester', 'actingEmployee', 'targetResource']) {
    const result = intersection([cap()], { [dimension]: cap({ fileIds: ['f1'], fileGrant: 'read_only', isOwner: false }) });
    assert.deepEqual(result.fileIds, ['f1']); assert.equal(result.fileGrant, 'read_only'); assert.equal(result.isOwner, false);
  }
  const result = intersection([cap(), cap({ fileIds: [], fileGrant: 'chat_only', isOwner: false })]);
  assert.deepEqual(result.fileIds, []); assert.equal(result.fileGrant, 'chat_only'); assert.equal(result.isOwner, false);
});
test('missing dimensions and an absent or empty audience fail closed', () => {
  for (const audience of [undefined, [], [undefined]]) {
    const result = intersection(audience); assert.deepEqual(result.roomIds, []); assert.deepEqual(result.fileIds, []); assert.equal(result.fileGrant, 'chat_only'); assert.equal(result.isOwner, false);
  }
  assert.deepEqual(intersection([cap()], { originRequester: undefined }).roomIds, []);
  assert.deepEqual(intersection([cap()], { actingEmployee: undefined }).roomIds, []);
  assert.deepEqual(intersection([cap()], { targetResource: undefined }).roomIds, []);
});
test('history and already-read memories are filtered by CURRENT complete file provenance', () => {
  const items = [
    { id: 'public', roomId: 'room-1', visibility: 'room_public' },
    { id: 'file', roomId: 'room-1', visibility: 'file_read_required', fileIds: ['f1'] },
    { id: 'memory', roomId: 'room-1', visibility: 'file_read_required', fileIds: ['f1', 'f2'], alreadyRead: true },
    { id: 'owner', roomId: 'room-1', visibility: 'owner_only' },
    { id: 'no-provenance', roomId: 'room-1', visibility: 'file_read_required', fileIds: [] },
    { id: 'other-room', roomId: 'room-2', visibility: 'room_public' },
    { id: 'unknown', roomId: 'room-1', visibility: 'whatever' },
  ];
  assert.deepEqual(filterVisibleItems(items, intersection([cap({ isOwner: false, fileIds: ['f1'] })])).map(x => x.id), ['public', 'file']);
  assert.deepEqual(filterVisibleItems(items, intersection([cap(), cap({ fileGrant: 'chat_only', isOwner: false })])).map(x => x.id), ['public']);
  assert.deepEqual(filterVisibleItems(items, undefined), []);
});
test('handoff cannot elevate owner, room, file or delivery authority', () => {
  const parent = cap({ roomIds: ['room-1'], fileIds: ['f1'], fileGrant: 'read_only', isOwner: false });
  const next = cap({ roomIds: ['room-1', 'room-2'], fileIds: ['f1', 'f2'] });
  assert.deepEqual(deriveHandoffScope(parent, next), parent);
  assert.equal(deriveHandoffScope(parent, cap({ fileGrant: 'chat_only' })).fileGrant, 'chat_only');
  assert.deepEqual(deriveHandoffScope(parent, undefined).roomIds, []);
});
test('run ids are deterministic, unambiguous and employee-scoped', () => {
  assert.equal(computeRunId(input), computeRunId({ ...input }));
  assert.notEqual(computeRunId(input), computeRunId({ ...input, employeePrincipalId: 'local:e2' }));
  assert.notEqual(computeRunId({ ...input, roomId: 'a:b', triggerMessageId: 'c' }), computeRunId({ ...input, roomId: 'a', triggerMessageId: 'b:c' }));
  assert.throws(() => computeRunId({ ...input, employeePrincipalId: `human:${fingerprint}` }));
  assert.deepEqual(RUN_STATUSES, ['accepted', 'running', 'committed', 'cancelled', 'failed', 'interrupted', 'outcome_unknown']);
  assert.deepEqual(TOOL_IDEMPOTENCY, ['idempotent', 'non_idempotent']);
});
test('accepted trigger is deduplicated and a committed run cannot run again', t => {
  const db = ledger(t); const first = db.recordAccepted(input);
  assert.deepEqual(db.recordAccepted(input), first);
  db.markRunning(first.runId); db.markCommitted(first.runId);
  assert.equal(db.recordAccepted(input).status, 'committed');
  assert.throws(() => db.markRunning(first.runId), code('run/invalid-transition'));
  assert.throws(() => db.createManualRetryAttempt(first.runId), code('run/invalid-transition'));
  assert.deepEqual(db.recoverPendingRuns(), []);
});
test('tool dispatch is write-ahead, unique, and must finish before commit', t => {
  const db = ledger(t); const { runId } = db.recordAccepted(input);
  assert.throws(() => db.recordToolDispatched(runId, { callId: 'send', idempotency: 'non_idempotent' }));
  db.markRunning(runId); db.recordToolDispatched(runId, { callId: 'send', idempotency: 'non_idempotent' });
  assert.throws(() => db.markCommitted(runId), code('run/pending-tool'));
  assert.throws(() => db.recordToolDispatched(runId, { callId: 'send', idempotency: 'non_idempotent' }));
  assert.throws(() => db.recordToolFinished(runId, { callId: 'missing' }), code('run/invalid-tool-transition'));
  db.recordToolFinished(runId, { callId: 'send', outcome: 'succeeded' }); db.markCommitted(runId);
  assert.equal(db.getToolCalls(runId)[0].status, 'finished');
});
test('abrupt process exit persists unknown outcomes; committed runs stay committed', t => {
  const path = join(directory(t), 'runs.sqlite');
  const moduleUrl = new URL('../packages/core/contracts/run-ledger.mjs', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { SqliteRunLedger } from ${JSON.stringify(moduleUrl)};
    const db = new SqliteRunLedger(${JSON.stringify(path)});
    const input = ${JSON.stringify(input)};
    const a = db.recordAccepted(input); db.markRunning(a.runId); db.markCommitted(a.runId);
    const b = db.recordAccepted({...input,triggerMessageId:'msg-2'}); db.markRunning(b.runId);
    db.recordToolDispatched(b.runId,{callId:'external-write',idempotency:'non_idempotent'});
    process.exit(0);
  `], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  const db = new SqliteRunLedger(path);
  const recovered = db.recoverPendingRuns();
  assert.equal(recovered.length, 1); assert.equal(recovered[0].status, 'outcome_unknown'); assert.equal(recovered[0].autoRetryAllowed, false);
  assert.equal(db.getRun(computeRunId(input)).status, 'committed');
  assert.throws(() => db.markRunning(recovered[0].runId), code('run/invalid-transition'));
  const retry = db.createManualRetryAttempt(recovered[0].runId);
  assert.equal(retry.parentRunId, recovered[0].runId); assert.notEqual(retry.attemptId, recovered[0].attemptId); assert.notEqual(retry.runId, recovered[0].runId); assert.equal(retry.status, 'accepted');
  db.close();
  const reopened = new SqliteRunLedger(path);
  assert.equal(reopened.getRun(recovered[0].runId).status, 'outcome_unknown');
  assert.equal(reopened.getRun(retry.runId).parentRunId, recovered[0].runId);
  reopened.close();
});
test('recovery allows only side-effect-free candidates and never rewinds finished side effects', t => {
  const db = ledger(t);
  for (const [triggerMessageId, idempotency, finished] of [['pure', 'idempotent', false], ['effect', 'non_idempotent', true]]) {
    const { runId } = db.recordAccepted({ ...input, triggerMessageId }); db.markRunning(runId);
    db.recordToolDispatched(runId, { callId: 'one', idempotency }); if (finished) db.recordToolFinished(runId, { callId: 'one' });
  }
  const result = db.recoverPendingRuns();
  assert.deepEqual(result.map(x => [x.status, x.autoRetryAllowed]), [['interrupted', true], ['interrupted', false]]);
  assert.throws(() => db.markRunning(result[1].runId), code('run/invalid-transition'));
});
test('cancel or failure during an unresolved non-idempotent call preserves uncertainty', t => {
  const db = ledger(t);
  for (const method of ['markCancelled', 'markFailed']) {
    const { runId } = db.recordAccepted({ ...input, triggerMessageId: method }); db.markRunning(runId);
    db.recordToolDispatched(runId, { callId: 'one', idempotency: 'non_idempotent' });
    assert.equal(db[method](runId).status, 'outcome_unknown');
  }
  const cancelled = db.recordAccepted({ ...input, triggerMessageId: 'normal-cancel' });
  assert.equal(db.markCancelled(cancelled.runId).status, 'cancelled');
  const failed = db.recordAccepted({ ...input, triggerMessageId: 'normal-fail' });
  assert.equal(db.markFailed(failed.runId).status, 'failed');
});
test('file commits and revocation are linearized, authorization checked inside queue', async () => {
  const queue = new ProjectFileAuthSerializer(); const events = []; let allowed = true; let release;
  const gate = new Promise(resolve => { release = resolve; });
  const commit1 = queue.run('project', async () => { assert.equal(allowed, true); events.push('first-start'); await gate; events.push('first-commit'); });
  const revoke = queue.run('project', () => { allowed = false; events.push('revoke'); });
  const commit2 = queue.run('project', () => { if (!allowed) throw new Error('revoked'); events.push('forbidden-commit'); });
  const rejected = assert.rejects(commit2, /revoked/);
  await Promise.resolve(); assert.deepEqual(events, ['first-start']);
  await queue.run('independent-project', () => events.push('other-project'));
  release(); await Promise.all([commit1, revoke, rejected]); await queue.drain();
  assert.deepEqual(events, ['first-start', 'other-project', 'first-commit', 'revoke']);
  assert.equal(await queue.run('project', () => 'queue-survives'), 'queue-survives');
});
test('revocation queued before a file commit denies that commit', async () => {
  const queue = new ProjectFileAuthSerializer(); let grant = true;
  const revoke = queue.run('p', () => { grant = false; });
  const commit = queue.run('p', () => { assert.equal(grant, false); return 'denied'; });
  await revoke; assert.equal(await commit, 'denied');
});
test('deliverable paths reject traversal, absolute/UNC, aliases, controls and Windows devices', () => {
  for (const path of ['', '../a', 'a/../b', './a', '/etc/passwd', '\\server\\share', 'C:\\x', 'C:x', 'a//b', 'a/', 'a\u0000b', 'a\nb', 'a\u007fb', 'CON', 'con.txt', 'PRN.doc', 'AUX', 'NUL', 'COM1', 'COM9.txt', 'LPT1', 'lpt9.log', 'COM¹', 'COM².txt', 'COM³.doc', 'LPT¹', 'LPT².log', 'a/COM¹.txt', 'a/CON.md', 'name.', 'name ', 'a:b', 'a?b']) assert.throws(() => validateRelativeDeliverablePath(path), code('file/unsafe-path'), path);
  assert.equal(validateRelativeDeliverablePath('交付/报告.docx'), '交付/报告.docx');
  assert.equal(validateRelativeDeliverablePath('reports\\final.pdf'), 'reports/final.pdf');
  assert.equal(validateRelativeDeliverablePath('COM10.txt'), 'COM10.txt');
});
test('usage records require independent attempt identity, cached counts and failure attribution', () => {
  const record = { attemptId: 'http-1', runId: 'r1', status: 'provider_reported', inputTokens: 10, outputTokens: 2, cacheReadTokens: 4, cacheWriteTokens: 1, outcome: 'succeeded', attribution: null };
  assert.equal(validateUsageAttempt(record), record);
  assert.throws(() => validateUsageAttempt({ ...record, attemptId: '' }));
  assert.throws(() => validateUsageAttempt({ ...record, cacheReadTokens: -1 }));
  assert.throws(() => validateUsageAttempt({ ...record, outcome: 'cancelled' }));
  assert.throws(() => validateUsageAttempt({ ...record, status: 'unavailable' }));
  const unknown = { ...record, attemptId: 'http-2', status: 'unavailable', inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, outcome: 'failed', attribution: 'transport-timeout' };
  assert.equal(validateUsageAttempt(unknown), unknown);
  assert.deepEqual(USAGE_STATUSES, ['provider_reported', 'estimated', 'unavailable']);
});
test('document isolation limits match the shared protocol', () => {
  assert.deepEqual([MAX_ZIP_ENTRIES, MAX_ZIP_ENTRY_BYTES, MAX_ZIP_TOTAL_BYTES, MAX_PNG_DIMENSION, MAX_PNG_PIXELS, WORKER_MAX_RSS_BYTES, WORKER_TIMEOUT_MS, MAX_CONCURRENT_PARSES], [2000, 20 * 1024 * 1024, 64 * 1024 * 1024, 4096, 16_777_216, 384 * 1024 * 1024, 15_000, 2]);
});
