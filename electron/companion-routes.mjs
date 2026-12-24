import { CrewLinkError, requireOwner } from '../packages/runtime/shared.mjs';
import { companionAccess } from '../packages/runtime/companion-access.mjs';
import { MAX_BODY_BYTES, PAIR_MS, SESSION_MS, ephemeral, connectKeys, originFor, relay } from '../packages/runtime/companion-protocol.mjs';

const object = properties => ({ type: 'object', properties });
const empty = object({});
const origin = value => { try { return Boolean(originFor(value)); } catch { return false; } };
export const COMPANION_SCHEMAS = Object.freeze({
  'companion:status': empty,
  'companion:start': object({
    url: { type: 'string', minLength: 8, maxLength: 2048, validate: origin },
    employeeId: { type: 'string', minLength: 1, maxLength: 128, pattern: /^[a-zA-Z0-9_-]+$/ },
  }),
  'companion:confirm': object({ verification: { type: 'string', minLength: 8, maxLength: 8, pattern: /^\d{8}$/ } }),
  'companion:stop': empty,
});

export function companionRoutes(options) {
  const { actor, runtime, interval = 1200, now = Date.now } = options;
  let current, closed = false, reason = '';
  const alive = session => !closed && current === session && now() < session.expires;
  const fail = code => { throw new CrewLinkError('companion/' + code); };
  function stop(why = '') {
    const old = current;
    current = undefined;
    reason = why;
    if (!old) return;
    clearTimeout(old.timer);
    old.abort.abort();
    if (old.handle) void relay(old.url, { action: 'close', handle: old.handle }, AbortSignal.timeout(3000)).catch(() => {});
  }
  function status() {
    requireOwner(actor);
    if (current && !alive(current)) stop('expired');
    const session = current;
    if (!session) return { phase: 'off', reason, employees: runtime.workspaceStore.listEmployees()
      .filter(e => e.status === 'active' && /^[A-Za-z0-9_-]{1,128}$/.test(e.id)).map(({ id, name }) => ({ id, name })) };
    const { phase, url, expires, name, code, reconnecting } = session;
    return { phase, url, expires, name, reconnecting: Boolean(reconnecting), ...(phase === 'waiting' ? { code } : {}) };
  }
  const request = (session, body) => relay(session.url, body, AbortSignal.any([session.abort.signal, AbortSignal.timeout(12000)]));
  async function poll(session) {
    if (current !== session) return;
    if (!alive(session)) return stop('expired');
    try {
      session.name = session.access.employee().name;
      const data = await request(session, { action: 'sync', handle: session.handle, packet: session.reply });
      if (!alive(session)) return;
      session.reply = undefined;
      session.reconnecting = false;
      session.lastContact = now();
      if (data.peer && !session.keys) {
        session.keys = await connectKeys(session.local, data.peer, session.code, false);
        session.local = undefined;
        session.peer = data.peer;
        session.phase = 'verify';
      }
      if (session.keys && session.peer !== data.peer) fail('invalid');
      if (session.phase === 'connected' && data.packet) {
        const input = await session.keys.open(data.packet);
        if (!alive(session)) return;
        let result;
        try {
          // Split only the already-redacted state. Each continuation uses this
          // same live pairing and never replays a send or approval.
          if (input?.action === 'moreState') {
            if (!session.remaining || input.offset !== session.remaining.offset) fail('invalid');
          } else {
            session.remaining = undefined;
            result = { ok:true, value:await session.access.dispatch(input) };
            if (input?.action === 'state') {
              const body = JSON.stringify(result);
              if (Buffer.byteLength(body) > MAX_BODY_BYTES) session.remaining = {body,offset:0};
            }
          }
          if (session.remaining) {
            const {body,offset} = session.remaining;
            const chunk = body.slice(offset,offset + Math.floor((MAX_BODY_BYTES - 128) / 6));
            const next = offset + chunk.length;
            session.remaining = next < body.length ? {body,offset:next} : undefined;
            result = { chunk, next:session.remaining?.offset };
          }
        }
        catch { result = { ok: false }; }
        if (!alive(session)) return;
        session.reply = await session.keys.seal(result);
      }
    } catch (error) {
      if (current !== session) return;
      if (error.message === 'companion/ended') return stop('ended');
      // Only transport failures are retried. Invalid or out-of-order packets
      // revoke this session, including when no request has been processed yet.
      if (!(error instanceof TypeError && error.message === 'fetch failed') && error.name !== 'TimeoutError') return stop('unavailable');
      if (now() - session.lastContact > 45000) return stop('unavailable');
      session.reconnecting = true;
    } finally {
      if (current === session) {
        session.timer = setTimeout(() => void poll(session), session.reply && !session.reconnecting ? 0 : interval);
        session.timer.unref();
      }
    }
  }
  const handlers = {
    'companion:status': status,
    'companion:start': async ({ url, employeeId }) => {
      requireOwner(actor);
      if (closed || current || !origin(url)) fail('unavailable');
      const session = current = { url: originFor(url), phase: 'starting', expires: now() + PAIR_MS, abort: new AbortController() };
      try {
        session.access = companionAccess(options, employeeId, () => alive(session));
        session.name = session.access.employee().name;
        session.local = await ephemeral();
        const data = await request(session, { action: 'create', key: session.local.key });
        if (!alive(session)) fail('ended');
        session.handle = data.handle;
        session.code = data.code;
        session.lastContact = now();
        session.phase = 'waiting';
        void poll(session);
        return status();
      } catch {
        if (current === session) stop('unavailable');
        fail('unavailable');
      }
    },
    'companion:confirm': ({ verification }) => {
      requireOwner(actor);
      if (!current || !alive(current) || current.phase !== 'verify') fail('ended');
      if (verification !== current.keys.verification) {
        stop('mismatch');
        fail('mismatch');
      }
      current.phase = 'connected';
      current.expires = now() + SESSION_MS;
      return status();
    },
    'companion:stop': () => { requireOwner(actor); stop(); return status(); },
  };
  return { handlers, close() { closed = true; stop(); } };
}
