import { useEffect, useRef, useState } from 'react';
import { invoke } from './api.js';
import { terminalStatuses } from './chat-state.js';

export function targetsAreBusy(runs, roomId, targets) {
  // A handoff retains its original audience even after the sender has finished.
  return Object.values(runs).some(run => run.roomId === roomId && !terminalStatuses.has(run.status) && targets.includes(run.employeeId));
}

export function chatSubmission(selection, targets, draft, triggerMessageId) {
  const target = selection.roomId || selection.dmRoomId || !targets.length ? {} : targets.length > 1 ? { employeeIds: targets } : { employeeId: targets[0] };
  return { ...selection, ...target, text: draft.text, triggerMessageId,
    ...(draft.vision ? {vision:draft.vision} : {}),
    attachments: draft.attachments.map(({ id }) => ({ id })), ...(draft.replyTo?.messageId && { replyTo: { messageId: draft.replyTo.messageId } }),
    ...(targets.length && draft.replyTo?.delivery && { delivery: draft.replyTo.delivery }),
    ...(targets.length ? { waitForAll: true } : {}),
  };
}

export async function submitChatMessage(item, steeringRunId) {
  const {text,triggerMessageId,vision,attachments}=item.payload;
  try {
    const response=steeringRunId
      ? await invoke('chat:steer',{runId:steeringRunId,text,triggerMessageId,
        ...(vision && {roomId:item.roomId,vision,attachments})})
      : await invoke('chat:send', item.payload);
    return {status:'sent',response};
  }
  catch (error) {
    if (String(error?.message ?? error).includes('run/employee-busy')) return { status: 'busy' };
    const messages = await invoke('chat:listMessages', {...item.selection,messageId:triggerMessageId}).catch(() => []);
    const sent = messages.some(message => message.messageId === item.payload.triggerMessageId);
    return sent ? { status: 'recorded' } : { status: 'failed', error };
  }
}

export function outboxDestination(item, data) {
  if (item.selection.projectId) {
    const project = data.projects.find(row => row.id === item.roomId && row.status === 'active');
    if (!project) return 'closed';
    if (item.targets.some(id => !project.members.some(member => member.principalId === `local:${id}`))) return 'missing-target';
  } else if (!data.employees.some(employee => employee.id === item.targets[0] && employee.status !== 'disabled')) return 'closed';
  return item.targets.every(id => data.employees.some(employee => employee.id === id && employee.status !== 'disabled')) ? 'available' : 'missing-target';
}

export function draftRecord(draft) {
  return { text: draft.text,
    ...(draft.vision && {vision:draft.vision}), ...(draft.sendOriginal !== undefined && {sendOriginal:draft.sendOriginal}),
    attachments: draft.attachments.map(({ id, name, kind, size }) => ({ id, name, kind, ...(size === undefined ? {} : { size }) })),
    ...(draft.replyTo?.messageId && { replyTo: draft.replyTo.messageId }),
    ...(draft.replyTo?.delivery && { delivery: draft.replyTo.delivery }), ...(draft.target ? { target: draft.target } : {}) };
}

export function restoreDraft(item) {
  return { text: item.text, attachments: item.attachments, recipients:item.recipients ?? item.targets, originalBinding:item.vision, sendOriginal:item.sendOriginal ?? (item.vision ? true : undefined),
    replyTo: item.replyTo || item.delivery ? { messageId: item.replyTo, delivery: item.delivery } : null, target: item.target ?? '' };
}

function restoredItem({ id, roomId, status, item }) {
  const selection = item.projectId ? { projectId: item.projectId } : { employeeId: item.targets[0] };
  const draft = restoreDraft(item);
  return { id, roomId, status, selection, draft, targets: item.targets };
}

const backoff = 1400;

export function useChatOutbox({ runs, data, onResult }) {
  const [paused,setPaused] = useState({}), [editing,setEditing] = useState(null);
  const isPaused = (roomId,targets) => paused[roomId] === true || Boolean(paused[roomId]?.some?.(id=>targets.includes(id)));
  const markPaused = (roomId,targets) => setPaused(old=>({...old,[roomId]:!targets?.length || old[roomId] === true ?
    true : [...new Set([...(old[roomId] || []),...targets])]}));
  const [items, setItems] = useState([]), [wake, setWake] = useState(0);
  const latest = useRef([]), inFlight = useRef(new Set()), revision = useRef(0), callback = useRef(onResult);
  callback.current = onResult;
  const commit = change => {
    const next = change(latest.current);
    if (next === latest.current) return;
    latest.current = next;
    revision.current++;
    setItems(next);
  };
  const update = (id, patch) => commit(old => old.map(row => row.id === id ? { ...row, ...patch } : row));
  const drop = id => commit(old => old.filter(row => row.id !== id));
  const countInRoom = roomId => latest.current.filter(item => item.roomId === roomId).length;

  const refresh = async () => {
    const version = revision.current;
    const rows = await invoke('outbox:list', {});
    if (revision.current !== version) return;
    commit(() => rows.map(row => {
      const old = latest.current.find(item => item.id === row.id);
      if (inFlight.current.has(row.id) && old) return old;
      return { ...restoredItem(row), ...(row.status === 'pending' ? { retryAfter: old?.retryAfter } : {}) };
    }));
  };

  useEffect(() => { void refresh().catch(error => callback.current(null, { status: 'load-failed', error })); }, []);
  const waitingForReceipt = items.some(item => item.status === 'checking' || (item.status === 'sending' && !inFlight.current.has(item.id)));
  useEffect(() => {
    if (!waitingForReceipt) return;
    const timer = setInterval(() => void refresh().catch(() => {}), 2500);
    return () => clearInterval(timer);
  }, [waitingForReceipt]);

  useEffect(() => {
    let nextAttempt = Infinity;
    const heads = new Set();
    for (const item of items) {
      const keys = item.targets.map(id=>JSON.stringify([item.roomId,id]));
      const blocked = keys.some(key=>heads.has(key));
      for (const key of keys) heads.add(key);
      if (blocked) continue;
      if (outboxDestination(item, data) !== 'available' || item.status !== 'pending' || inFlight.current.has(item.id)) continue;
      if (isPaused(item.roomId,item.targets) || editing?.id === item.id || targetsAreBusy(runs,item.roomId,item.targets)) continue;
      if (item.retryAfter > Date.now()) { nextAttempt = Math.min(nextAttempt, item.retryAfter); continue; }
      inFlight.current.add(item.id);
      update(item.id, { status: 'sending' });
      void invoke('outbox:send', { id: item.id, ...(item.retry ? { retry: true } : {}) }).then(outcome => {
        inFlight.current.delete(item.id);
        if (outcome.status === 'sent' || outcome.status === 'removed') { drop(item.id); callback.current(item, outcome); }
        else if (outcome.status === 'paused') {
          markPaused(item.roomId,outcome.pausedTargets);
          update(item.id,{status:'pending'});
        }
        else if (outcome.status === 'busy') update(item.id, { status: 'pending', retry: false, retryAfter: Date.now() + backoff });
        else if (outcome.status === 'blocked') void refresh().catch(() => update(item.id, { status: 'checking' }));
        else {
          update(item.id, { status: outcome.status, retry: false });
          if (outcome.status === 'failed') callback.current(item, outcome);
        }
      }).catch(error => {
        inFlight.current.delete(item.id);
        update(item.id, { status: 'checking', retry: false });
        callback.current(item, { status: 'checking', error });
        void refresh().catch(() => {});
      });
    }
    if (Number.isFinite(nextAttempt)) {
      const timer = setTimeout(() => setWake(value => value + 1), Math.max(0, nextAttempt - Date.now()));
      return () => clearTimeout(timer);
    }
  }, [items, runs, data, wake, paused, editing]);

  return {
    items, countInRoom, paused, editing, setEditing,
    markPaused, isPaused,
    pause: async (roomId,value,targets) => {
      if (value) markPaused(roomId,targets);
      await invoke('outbox:pause',{roomId,paused:value,...(targets?.length && {targets})});
      if (!value) setPaused(old=>({...old,[roomId]:false}));
    },
    change: async (item,patch) => {
      await invoke('outbox:change',{id:item.id,...patch});
      await refresh();
      if ('text' in patch) setEditing(null);
    },
    steer: async (item,runId) => {
      if (inFlight.current.has(item.id)) return;
      inFlight.current.add(item.id);
      update(item.id,{status:'sending'});
      try {
        const outcome = await invoke('outbox:steer',{id:item.id,runId});
        if (outcome.status === 'sent') { drop(item.id); callback.current(item,outcome); }
        else if (outcome.status==='removed') drop(item.id);
        else if (outcome.status==='paused') {
          markPaused(item.roomId,outcome.pausedTargets);
          update(item.id,{status:'pending'});
        } else update(item.id,{status:outcome.status==='checking'?'checking':'failed'});
        return outcome.status;
      } catch {
        update(item.id,{status:'checking'});
        return 'checking';
      } finally { inFlight.current.delete(item.id); }
    },
    shouldQueue: (roomId,targets) => targetsAreBusy(runs,roomId,targets) || latest.current.some(item=>item.roomId===roomId &&
      !isPaused(roomId,item.targets) && item.targets.some(id=>targets.includes(id)) &&
      // An unsent group message waiting for a busy colleague does not reserve its idle recipients.
      !(item.status==='pending' && item.targets.length>1 && targetsAreBusy(runs,roomId,item.targets))),
    enqueue: async item => {
      const id = item.payload.triggerMessageId;
      const outcome = await invoke('outbox:save', { id, item: { ...draftRecord(item.draft), targets:item.targets, ...(item.selection.projectId && {projectId:item.selection.projectId}) } });
      if (outcome.status === 'saved') commit(old => old.some(row => row.id === id) ? old : [...old, { ...restoredItem(outcome.row), retryAfter: item.retryAfter }]);
      return outcome;
    },
    retry: item => update(item.id, { status: 'pending', retry: true, retryAfter: 0 }),
    remove: async item => {
      await invoke('outbox:remove', { id: item.id });
      drop(item.id);
    },
  };
}
