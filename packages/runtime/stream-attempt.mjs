// Also race the transport itself so the SDK can release its internal request
// timers even if a custom fetch implementation fails to reject on abort.
export async function abortable(signal, operation) {
  signal.throwIfAborted();
  const interrupted = Promise.withResolvers();
  const abort = () => interrupted.reject(signal.reason);
  signal.addEventListener('abort', abort, { once:true });
  try {
    return await Promise.race([operation(), interrupted.promise]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

// Race the entire stream once. An adapter can ignore abort or never resolve its
// iterator, so cancelling the HTTP request alone cannot settle our usage row.
export async function watchStream({ signal: caller, idleMs, open, onDelta, onToolCall }) {
  caller?.throwIfAborted();
  const idle = new AbortController();
  const signal = caller ? AbortSignal.any([caller, idle.signal]) : idle.signal;
  const timer = setTimeout(() => idle.abort(new DOMException('Stream idle timeout', 'TimeoutError')), idleMs);
  async function consume() {
    const stream = await open(signal);
    signal.throwIfAborted();
    for await (const event of stream) {
      signal.throwIfAborted();
      if (event.type === 'toolcall_start' || event.type === 'toolcall_delta' || event.type === 'toolcall_end')
        onToolCall?.();
      if (event.type === 'done') return event.message;
      if (event.type === 'error') return event.error;
      if (['text_delta', 'thinking_delta', 'toolcall_delta'].includes(event.type) &&
          typeof event.delta === 'string' && event.delta.length) {
        timer.refresh();
        onDelta(event.type, event.delta);
      }
    }
    return stream.result();
  }
  try {
    return await abortable(signal, consume);
  } catch (error) {
    // A revoked audience or a broken consumer must also close the connection.
    if (!signal.aborted) idle.abort(error);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function retryableFailure(error) {
  const status = Number(error?.status ?? error?.statusCode);
  if (status) return status === 408 || status === 429 || status >= 500 && status <= 599;
  if (error?.name === 'AbortError' || error?.stopReason === 'aborted' || /^(auth|provider|run)\//.test(error?.code)) return false;
  const detail = [error?.code, error?.cause?.code, error?.message, error?.errorMessage].join(' ');
  return /\b(408|429|5\d\d)\b|network|fetch failed|connection|ECONN|EPIPE|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|UND_ERR_|socket|rate.?limit|time[ -]?out|timed out|stream ended without finish_reason|premature close|terminated/i.test(detail);
}
