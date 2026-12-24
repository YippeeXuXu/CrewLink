import { useEffect, useRef, useState } from 'react';
import { invoke, subscribe } from './api.js';

// Partial output is transient. A cancel, failed stream or room switch leaves the saved draft intact.
export function usePromptOptimization({ roomId, enabled, complete, failed }) {
  const current = useRef(null);
  const [stream, setStream] = useState(null);
  function cancel() {
    const job = current.current;
    if (!job) return;
    current.current = null;
    job.unsubscribe();
    setStream(null);
    void invoke('prompt:cancel', { requestId:job.requestId }).catch(() => {});
  }
  useEffect(() => cancel, [roomId, enabled]);

  async function start(draft, employeeId, attachments) {
    if (current.current || !enabled || !draft.trim()) return;
    const requestId = crypto.randomUUID();
    const job = { requestId };
    current.current = job;
    setStream({roomId, text:''});
    job.unsubscribe = subscribe(event => {
      if (current.current !== job || event.type !== 'prompt_delta' || event.roomId !== roomId || event.requestId !== requestId) return;
      setStream(old => old && {roomId, text:old.text + event.delta});
    });
    try {
      const result = await invoke('prompt:optimize', { roomId, requestId, draft, employeeId, attachmentNames:attachments.map(a=>a.name) });
      if (current.current !== job) return;
      if (!result?.text?.trim()) failed();
      else complete(result.text, draft);
    } catch (error) {
      if (current.current === job) failed(error);
    } finally {
      if (current.current === job) {
        current.current = null;
        job.unsubscribe();
        setStream(null);
      }
    }
  }
  return { start, cancel, running:stream?.roomId === roomId, text:stream?.roomId === roomId ? stream.text : '' };
}
