// One writer per room drawer. A blur, a pending debounce and a toolbar action can
// all request the same save before the first meeting:start has returned.
export function createMeetingAutosave({ invoke, roomId, onRecord, onStart, onError, onSaved }) {
  let record = null, draft = null, timer, pending;

  function publish(next) {
    if (next && next.id === record?.id && next.revision < record.revision) return;
    record = next;
    onRecord(next);
  }
  async function ensure(title) {
    if (!record) {
      const next = await invoke('meeting:start', { roomId, title });
      publish(next);
      onStart(next);
    }
    return record;
  }
  async function save({ title, ...fields }) {
    if (!record && !fields.notes?.trim()) return;
    let current = await ensure(title);
    const key = { roomId, id: current.id };
    // A native caption can arrive between any two IPC calls. Retry only when
    // the stored notes are unchanged, never overwrite another editor's text.
    for (let attempt = 0; Object.keys(fields).some(key => current[key] !== fields[key]); attempt++) {
      try {
        publish(await invoke('meeting:update', { ...key, expectedRevision: current.revision, ...fields, ...(fields.minutes !== undefined && { draft: true }) }));
        return;
      } catch (error) {
        if (attempt >= 3 || !String(error?.message ?? error).includes('meeting/changed')) throw error;
        const latest = await invoke('meeting:read', key);
        if (Object.keys(fields).some(key => latest[key] !== current[key] && latest[key] !== fields[key])) throw error;
        publish(latest);
        current = latest;
      }
    }
  }
  async function flush() {
    clearTimeout(timer);
    while (draft) {
      if (!pending) {
        const writing = draft;
        pending = save(writing).then(() => {
          if (draft === writing) {
            draft = null;
            if (writing.minutes !== undefined) onSaved?.();
          }
          onError(null);
        }).finally(() => { pending = null; });
      }
      await pending;
    }
    return record;
  }
  function persist() {
    if (draft) flush().catch(onError);
  }
  function schedule(fields) {
    draft = { ...draft, ...fields };
    clearTimeout(timer);
    timer = setTimeout(persist, 600);
  }
  return { edit: (notes, title) => schedule({ notes, title }), editMinutes: minutes => schedule({ minutes }), persist, flush, ensure, publish };
}
