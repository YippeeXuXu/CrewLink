import { hostMentionMembers, projectMentions } from '../../packages/shared/project-mentions.js';
import { joinedMembers } from './joined-members.js';
import { canPost } from '../../packages/shared/external-grants.js';
import { CHAT_LIMITS } from '../../packages/shared/collaboration-limits.js';
import StewardSetup, { WelcomeSteps } from './StewardSetup.jsx';
import { DictationBar, VoiceButton, appendSpeech, useDictation } from './Dictation.jsx';
import { messageReferences } from './message-references.js';
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { invoke, subscribe, isDesktop } from './api.js';
import { Avatar, Icon, Toast, errorText } from './ui.jsx';
import { ActionMenu, CustomSelect, MentionMenu } from './components/Select.jsx';
import GroupAvatar from './components/GroupAvatar.jsx';
import { AttachmentCard, Message, LiveActivity, InteractionDock } from './ChatParts.jsx';
import MessageSelection from './MessageSelection.jsx';
import DiscussionPanel from './DiscussionPanel.jsx';
import MeetingPanel from './MeetingPanel.jsx';
import ImageStudio from './ImageStudio.jsx';
import { openDocument, fileTarget } from './DocumentActions.jsx';
import { deliveredPaths } from '../../packages/shared/delivery-reference.js';
import { CommandsMenu, ManageCommands, PinnedMessages } from './ChatPreferences.jsx';
import { composerCommands, editCommand, isLongText, skillMarkers } from './composer-tools.js';
import { usePromptOptimization } from './use-prompt-optimization.js';
import { defaultProjectRecipient, shouldSendOnEnter, employeeRole, starterPrompts, popularColleagues, ownsProject, templateDescriptions, employeeModelConfig } from './presentation.js';
import { messageRhythm, roomOf, reduceRunEvent, terminalStatuses, authorOf, quoteOf, quoteExcerpt, appendAttachments, canConfirmInRoom, confirmationsByRoom, emptyConfirmations, nextConfirmationDeadline, reduceConfirmations } from './chat-state.js';
import { ALL_MENTION_ID, findActiveMention, extractMentionedEmployeeIds, mentionsAll } from '../../packages/shared/mentions.js';
import { mergePage, historyRefresh } from './chat-history.js';
import { useChatReading } from './use-chat-reading.js';
import { draftRecord, restoreDraft, chatSubmission, outboxDestination, submitChatMessage, useChatOutbox } from './use-chat-outbox.js';
import { copyText } from './clipboard.js';

const bytesToBase64 = buffer => {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
};

const emptyDraft = { text: '', attachments: [], replyTo: null, target: '' };
const emptyAnswer = { custom: '' };
const emptyCards = [];
const emptyPins = [];
const emptyHistory = { roomId: null, messages: [] };
const handled = status => ['allowed','denied','answered'].includes(status);

const feedbackLabels = {
  cancelled: '已停止本次回复', expired: '确认已超时', unavailable: '这项确认已结束',
};

export function usePendingConfirmations(data) {
  const latest = useRef(emptyConfirmations), revision = useRef(0);
  const [state, setState] = useState(emptyConfirmations);
  const update = useCallback(action => {
    const next = reduceConfirmations(latest.current, { ...action, now: Date.now() });
    if (next !== latest.current) { latest.current = next; setState(next); }
  }, []);
  useEffect(() => subscribe(event => {
    if (event.type === 'approval_required' || event.type === 'interaction' ||
        (event.type === 'run_status' && terminalStatuses.has(event.status))) {
      update({ type: 'event', event, revision: ++revision.current });
    }
  }), [update]);
  useEffect(() => {
    const deadline = nextConfirmationDeadline(state);
    if (!Number.isFinite(deadline)) return;
    const timer = setTimeout(() => update({ type: 'expire' }), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [state, update]);
  const byRoom = useMemo(() => confirmationsByRoom(state, data), [state, data]);
  const currentRevision = useCallback(() => revision.current, []);
  const load = useCallback((data, revision) => update({ type: 'snapshot', data, revision }), [update]);
  const finish = useCallback((card, status, confirmed) => update({ type: 'finish', card, status, confirmed }), [update]);
  const submitting = useRef(new Set()), grants = useRef(new Map());
  const dismissFeedback = useCallback(item => {
    grants.current.delete(item.key);
    update({ type: 'dismiss-feedback', item });
  }, [update]);
  const coversCancellation = useCallback(runId => latest.current.cancellations.has(runId) || [...latest.current.pending.values()].some(card => card.runId === runId), []);
  const isPending = card => latest.current.pending.has(card.key) && !(card.expiresAt <= Date.now());
  const [submission, setSubmission] = useState(new Map());
  useEffect(() => {
    setSubmission(old => [...old.keys()].every(key => state.pending.has(key)) ? old :
      new Map([...old].filter(([key]) => state.pending.has(key))));
  }, [state.pending]);
  async function submitConfirmation(source, method, payload, status, refresh) {
    if (!isPending(source) || !canConfirmInRoom(source, data) || submitting.current.has(source.key)) return;
    submitting.current.add(source.key);
    setSubmission(old => new Map(old).set(source.key, { busy: true, error: '' }));
    let errorMessage = '';
    try {
      const response = await invoke(method, payload);
      if (response?.grant?.id) grants.current.set(source.key, response.grant.id);
      finish(source, status, true);
    } catch (error) {
      const code = String(error?.message ?? error);
      if (/interaction\/not-pending|approval\/(?:already-decided|not-found)|run\/not-active|auth\/|project\/archived|employee\/unavailable/.test(code)) {
        finish(source, source.expiresAt <= Date.now() ? 'expired' : 'unavailable');
      } else if (/interaction\/invalid-answer/.test(code)) {
        errorMessage = '请选择有效选项，或填写自定义回答。';
      } else {
        errorMessage = errorText(error);
      }
    } finally {
      submitting.current.delete(source.key);
      const canRetry = errorMessage && isPending(source);
      setSubmission(old => {
        const next = new Map(old);
        if (canRetry) next.set(source.key, { busy: false, error: errorMessage });
        else next.delete(source.key);
        return next;
      });
    }
    if (method === 'approval:decide') void refresh();
    return errorMessage || latest.current.feedback.get(source.roomId)?.find(item => item.key === source.key);
  }
  function decide(source, decision, refresh) {
    return submitConfirmation(source, 'approval:decide', { approvalId:source.id, decision }, decision === 'deny' ? 'denied' : 'allowed', refresh);
  }
  async function activeGrant(item) {
    const grantId = grants.current.get(item.key);
    if (!grantId) return;
    const active = await invoke('approval:listGrants', {});
    return active.some(grant => grant.id === grantId) ? grantId : null;
  }
  async function revoke(item) {
    const grantId = await activeGrant(item);
    if (!grantId) return '授权已用完或失效';
    await invoke('approval:revokeGrant', { grantId });
    return '已撤销授权，已执行的操作不受影响';
  }
  return { byRoom, submission, submitConfirmation, decide, revoke, activeGrant, feedback: state.feedback, currentRevision, load, finish, dismissFeedback, coversCancellation, isPending };
}

export default function ChatPane({ firstDraft, consumeDraft, editKey, reportWork, detailEmployeeId, reportTools, files, openPerson, openSchedules, openKnowledge, openSettings, fileReference, setFileReference, openRoom, firstUnread, onRead, obscured, selection, data, project, employee, peer, refresh, openModels, configureEmployee, searchTarget, confirmations, confirmationTarget, preferences, savePreferences, onOpenDelivery, onMessageAction, deliveryBlocked = false, active = true }) {
  const roomId = roomOf(selection), [drafts, setDrafts] = useState({});
  const joined = project?.joinedLinkId && data.joinedLinks?.find(link => link.id === project.joinedLinkId);
  const connected = joined?.connectionStatus === 'connected' || (joined?.connectionStatus === 'local_preview' && joined.outgoingLinkId);
  const viewOnly = project?.joinedLinkId && (!canPost(joined?.accessLevel) || !connected);
  const draft = viewOnly ? emptyDraft : drafts[roomId] ?? emptyDraft;
  const [history, setHistory] = useState(emptyHistory), [runs, setRuns] = useState({});
  const ready = history.roomId === roomId;
  // A history refresh can race the terminal event. Keep the user's prompt visible.
  const activeIds = JSON.stringify(Object.keys(runs).filter(id => runs[id].roomId === roomId && !terminalStatuses.has(runs[id].status)));
  const messages = useMemo(() => {
    if (!ready) return emptyHistory.messages;
    if (activeIds === '[]') return history.messages;
    const ids = new Set(JSON.parse(activeIds));
    const pending = item => item.role === 'assistant' && ids.has(item.runId);
    return history.messages.some(pending) ? history.messages.filter(item => !pending(item)) : history.messages;
  }, [ready, history, activeIds]);
  const [selectionMode, setSelectionMode] = useState(null);
  const selecting = active && selectionMode?.roomId === roomId;
  const selectedMessages = selecting ? messages.filter(message => selectionMode.ids.has(message.messageId)) : [];
  useEffect(() => { setSelectionMode(null); }, [roomId, active]);
  useEffect(() => {
    if (!ready) return;
    setSelectionMode(old => {
      if (old?.roomId !== roomId) return old;
      const ids = new Set(messages.filter(message => old.ids.has(message.messageId)).map(message => message.messageId));
      if (!ids.size) return null;
      return ids.size === old.ids.size ? old : { roomId, ids };
    });
  }, [messages, ready, roomId]);
  function toggleMessage(id) {
    setSelectionMode(old => {
      const ids = new Set(old?.roomId === roomId ? old.ids : []);
      if (ids.has(id)) ids.delete(id); else ids.add(id);
      return ids.size ? { roomId, ids } : null;
    });
  }
  const [selectedCards, setSelectedCards] = useState(new Map()), [expandedCard, setExpandedCard] = useState(null), [answers, setAnswers] = useState(new Map());
  const composer = useRef();
  const { submission, submitConfirmation, decide } = confirmations;
  const cards = confirmations.byRoom.get(roomId) ?? emptyCards;
  const card = cards.find(item => item.key === selectedCards.get(roomId)) ?? cards[0];
  const expanded = Boolean(active && card && card.key === expandedCard);

  const result = active && !expanded ? confirmations.feedback.get(roomId)?.find(item => canConfirmInRoom(item, data)) : null;
  const { dismissFeedback, coversCancellation } = confirmations;
  const [revocable, setRevocable] = useState(null);
  useEffect(() => {
    let live = true;
    setRevocable(null);
    if (result?.status === 'allowed') {
      confirmations.activeGrant(result).then(id => { if (live && id) setRevocable(result); }).catch(() => {});
    }
    return () => { live = false; };
  }, [result]);
  useEffect(() => {
    if (!result) return;
    if (['answered', 'denied'].includes(result.status)) return void dismissFeedback(result);
    const timer = setTimeout(() => dismissFeedback(result), result.status === 'allowed' ? 4000 : 2200);
    return () => clearTimeout(timer);
  }, [result, dismissFeedback]);
  const lastTarget = useRef(null);
  useEffect(() => {
    const requested = active && confirmationTarget !== lastTarget.current && confirmationTarget?.cardKey;
    setExpandedCard(requested || null);
    if (requested) {
      lastTarget.current = confirmationTarget;
      setSelectedCards(old => new Map(old).set(roomId, requested));
    }
  }, [roomId, active, confirmationTarget]);
  useEffect(() => {
    const keys = new Set([...confirmations.byRoom.values()].flat().map(item => item.key));
    const liveEntries = old => [...old].every(([key]) => keys.has(key)) ? old : new Map([...old].filter(([key]) => keys.has(key)));
    setAnswers(liveEntries);
    setSelectedCards(old => [...old.values()].every(key => keys.has(key)) ? old : new Map([...old].filter(([, key]) => keys.has(key))));
    setExpandedCard(old => keys.has(old) ? old : null);
  }, [confirmations.byRoom]);
  const [repair, setRepair] = useState(null);
  const showFailure = useCallback((error, employeeId, terminal = false) => {
    const code = [error?.reason, error?.code, error?.message, error?.status, typeof error === 'string' ? error : ''].join(' ');
    const key = /key-required|invalid[_-](api[_-])?key|unauthorized|\b401\b|密钥失效/i.test(code);
    const balance = /insufficient[_-](balance|quota)|\b402\b|余额不足/i.test(code);
    if (!terminal && !key && !balance && !/provider\/|model\/|模型请求失败/.test(code)) return false;
    const text = key ? '密钥无效或已过期，请检查所用平台的密钥。'
      : balance ? '平台余额不足，请充值或换用其他模型。'
      : error?.reason === 'provider/retries-exhausted' ? `模型连接失败，已重试 ${error.retries} 次，本次回复未完成。`
      : '模型未能完成回复，请检查平台密钥、余额或模型。';
    setRepair({text, employeeId});
    return true;
  }, []);
  const [toast, setToast] = useState(''), toastSequence = useRef(0);
  const notify = useCallback(message => setToast(message ? { text: message, id: ++toastSequence.current } : null), []);
  useEffect(() => { if (!toast) return; const timer = setTimeout(() => setToast(null), 2200); return () => clearTimeout(timer); }, [toast]);
  const [sending, setSending] = useState(false), [staging, setStaging] = useState(false), [dragging, setDragging] = useState(false), [highlight, setHighlight] = useState('');
  const currentSelection = useRef(selection), currentRoom = useRef(roomId), messageRequest = useRef(0), textarea = useRef(), dragDepth = useRef(0), highlightTimer = useRef(), sendLock = useRef(false), stageLock = useRef(false);
  const directAttempts = useRef(new Map()), queuedDrafts = useRef(new WeakMap());
  currentSelection.current = selection; currentRoom.current = roomId;
  const roster = useMemo(() => project?.joinedLinkId ? joinedMembers(project, joined, data.employees, data.userProfile)
    : project ? hostMentionMembers(project, data.employees) : data.employees,
    [project, joined, data.employees, data.userProfile]);
  const available = useMemo(() => project?.joinedLinkId ? roster.filter(person => person.callable) : roster.filter(person => !person.remote), [project, roster]);
  const hostWithPartners = Boolean(project && !project.joinedLinkId && roster.length > available.length);
  const memberPicker = hostWithPartners || Boolean(joined);
  const canMentionAll = roster.length > 0;
  // Scheduling and discussion can suggest a colleague. A chat message only
  // dispatches to concrete names present in the current draft.
  const recipient = project ? defaultProjectRecipient(project, data.employees) : employee;
  useEffect(() => {
    if (!reportWork) return;
    // Only publish activity metadata when a stage changes, never streamed text or reasoning.
    const activeWork = Object.values(runs).filter(run => !terminalStatuses.has(run.status));
    reportWork(previous => previous?.length === activeWork.length && previous.every((row, i) => {
      const run = activeWork[i];
      return row.runId === run.runId && row.roomId === run.roomId && row.employeeId === run.employeeId && row.phase === run.phase;
    }) ? previous : activeWork.map(({ runId, roomId, employeeId, phase }) => ({ runId, roomId, employeeId, phase })));
  }, [runs, reportWork]);
  const currentRuns = Object.values(runs).filter(run => run.roomId === roomId && !terminalStatuses.has(run.status) && (!project || run.employeeId));
  const activeTrace = currentRuns.find(run=>run.employeeId===detailEmployeeId && run.contextTrace?.toolNames)?.contextTrace;
  const recentTrace = detailEmployeeId && messages.findLast(message=>message.authorPrincipalId==='local:'+detailEmployeeId && message.contextTrace?.toolNames)?.contextTrace;
  useEffect(()=>{
    if (detailEmployeeId) reportTools?.({roomId,employeeId:detailEmployeeId,trace:activeTrace ?? recentTrace,live:Boolean(activeTrace)});
  },[roomId,detailEmployeeId,activeTrace,recentTrace,reportTools]);
  const model = !project && employee ? employeeModelConfig(employee, data) : {};

  const emptyGroup = project?.status === 'active' && !project.joinedLinkId && !roster.length;
  const steward = employee?.id === 'steward' && !project && !peer;
  const match = useMemo(() => {
    const known = new Set((files ?? []).map(file=>file.path));
    for (const message of messages) for (const path of deliveredPaths(message)) known.add(path);
    return messageReferences([...known].map(path=>({path})),data.employees,data.projects);
  },[files,messages,data.employees,data.projects]);
  const closed = viewOnly || project?.status === 'archived' || peer?.status === 'closed' || (!peer && !project && (!employee || employee.status === 'disabled'));
  const [dismissedMention, setDismissedMention] = useState(false), [caret, setCaret] = useState(null);
  useEffect(() => { setDismissedMention(false); }, [draft.text, roomId]);
  useEffect(() => setCaret(null), [roomId]);
  const activeMention = project ? findActiveMention(draft.text, caret ?? draft.text.length) : null;
  const mention = activeMention?.query;
  const mentionOpen = Boolean(project && mention !== undefined && !dismissedMention && !closed && !sending);
  const mentionItems = mentionOpen ? [
    ...(canMentionAll ? [{ id: ALL_MENTION_ID, label: '所有人', description: '通知全群，不安排员工' }] : []),
    ...roster.map(e => ({ id: e.id, label: e.name, description: e.badge === '外部员工' && e.partnerName ? e.badge + ' · ' + e.partnerName : e.badge ?? e.role })),
  ].filter(item => item.label.toLocaleLowerCase().includes(mention.toLocaleLowerCase()) ||
    (item.id === ALL_MENTION_ID && mention.toLowerCase() === 'all')) : [];
  const {ids:mentions, targets:textMentions, externalIds, ambiguous} = useMemo(() =>
    projectMentions(project ? draft.text : '', roster, Boolean(joined)), [project,roster,draft.text,joined]);
  const namedRecipients = mentions.map(id=>roster.find(person=>person.id===id)?.name).filter(Boolean);
  const resolvedTargets = project ? textMentions : employee ? [employee.id] : [];
  const humanPost = Boolean(project && !resolvedTargets.length);
  const remoteTargets = joined ? resolvedTargets.filter(id => available.some(e => e.remote && e.id === id)) : [];
  const missingModels = resolvedTargets.map(id=>available.find(person=>person.id===id)).filter(person=>person && !person.remote && !employeeModelConfig(person,data).ready);
  const missingModel = missingModels[0];
  const hasModel = humanPost || emptyGroup || (project ? !missingModel : Boolean(model.ready));
  const configureModel = () => missingModel && !steward && configureEmployee ? configureEmployee(missingModel) : openModels();
  const images = draft.attachments.filter(item => item.kind === 'image');
  const hasImages = !peer && images.length > 0;
  const withinLimits = images.every(item => !item.mime || ['image/png','image/jpeg','image/webp'].includes(item.mime)) &&
    images.reduce((size,item) => size + (item.size ?? 0),0) <= CHAT_LIMITS.originalImageBytes;
  const visionRecipient = !peer && resolvedTargets.length===1 ? available.find(person=>person.id===resolvedTargets[0]) : null;
  const visionModel = visionRecipient && employeeModelConfig(visionRecipient,data);
  const external = project?.members.some(member => /^(peer|human):/.test(member.principalId));
  const vision = withinLimits && visionModel?.ready &&
    !external && !project?.joinedLinkId && !closed ? {
      employeeId:visionRecipient.id,accountId:visionModel.account.id,modelId:visionModel.modelId,baseUrl:visionModel.account.baseUrl,
    } : null;
  const draftRecipients = humanPost && externalIds.length ? externalIds : resolvedTargets;
  const targetChanged = draft.recipients?.length && (draft.recipients.length!==draftRecipients.length ||
    draft.recipients.some(id=>!draftRecipients.includes(id)));
  const chosenRecipient = vision && textMentions.includes(vision.employeeId);
  const serviceChanged = draft.originalBinding && Object.keys(draft.originalBinding)
    .some(key=>!(key==='employeeId' && chosenRecipient) && vision?.[key]!==draft.originalBinding[key]);
  const includeImages = Boolean(hasImages && vision && !serviceChanged);
  const privateRoom = !closed && !peer && !external && !project?.joinedLinkId;
  const canOptimize = privateRoom && isDesktop && hasModel && !!resolvedTargets.length;
  const optimization = usePromptOptimization({
    roomId, enabled:canOptimize && active && !selecting,
    failed:error => notify(error ? errorText(error) : '未生成改写内容，已保留原文。'),
    complete(text, original) {
      const mentions = value => project ? JSON.stringify([mentionsAll(value), extractMentionedEmployeeIds(value, available).sort()]) : '';
      if (mentions(text) !== mentions(original) || skillMarkers(text) !== skillMarkers(original)) {
        notify('改写改变了收件人或技能，已保留原文。');
        return;
      }
      setDrafts(old => old[roomId]?.text === original ?
        {...old, [roomId]:{...old[roomId], text, optimizedFrom:original}} : old);
      setCaret(text.length);
      textarea.current?.focus();
    },
  });
  function patchDraft(before, patch) {
    if (patch.text !== undefined && patch.text !== before.text) {
      patch = {...patch, optimizedFrom:undefined};
      // Bind a public mention to its original identity across roster refreshes
      // and draft restoration. A rename or a departure must not start the default AI.
      const bound = before.recipients?.some(id => /^(human|peer):/.test(id));
      if (!joined && (hostWithPartners || bound)) {
        const next = projectMentions(patch.text, roster, false);
        if (next.externalIds.length && !next.targets.length) patch.recipients = next.externalIds;
        else if (bound && (!/[@＠]/.test(patch.text) || (!targetChanged && next.targets.length))) patch.recipients = undefined;
      }
    }
    if (!patch.attachments) return {...before,...patch};
    const images=patch.attachments.some(item=>item.kind==='image');
    if (!images) return {...before,...patch,originalBinding:undefined,sendOriginal:undefined};
    if (before.attachments.some(item=>item.kind==='image')) return {...before,...patch};
    // Bind the default image destination at selection time, even while the
    // asynchronous picker is still staging a file for a different visible room.
    return {...before,...patch,originalBinding:vision ?? undefined,sendOriginal:Boolean(vision)};
  }
  const updateDraft = patch => setDrafts(old => ({ ...old, [roomId]:patchDraft(old[roomId] ?? emptyDraft,patch) }));

  useEffect(() => {
    if (!firstDraft || firstDraft.roomId !== roomId || !employee || closed) return;
    setDrafts(old => old[roomId] ? old : {...old, [roomId]:{...emptyDraft,text:firstDraft.text}});
    consumeDraft(null);
    textarea.current?.focus();
  }, [firstDraft, roomId, employee, closed, consumeDraft]);

  function prefill(text) {
    const value = [draft.text, text].filter(Boolean).join('\n');
    updateDraft({text:value});
    setCaret(value.length);
    textarea.current?.focus();
  }

  const voice = useDictation(roomId, active && !closed && !selecting, (targetRoom, text, visible) => {
    setDrafts(old => {
      const current = old[targetRoom] ?? emptyDraft;
      return {...old, [targetRoom]:patchDraft(current,{text:appendSpeech(current.text,text)})};
    });
    if (visible && targetRoom === currentRoom.current) textarea.current?.focus();
  }, notify);
  const draftText = optimization.text || appendSpeech(draft.text,voice.state?.text ?? '');


  const positions = useRef(new Map()), currentHistory = useRef(), pageJump = useRef();
  currentHistory.current=history;
  const loadMessages = useCallback(async (range={},jumpTo) => {
    const location = currentSelection.current, targetRoom = roomOf(location);
    if (!Object.keys(range).length && currentHistory.current?.roomId===targetRoom && currentHistory.current.newer) return;
    const request = ++messageRequest.current;
    const {latest,...cursor}=range;
    const result = await invoke('chat:listMessages', {...location,page:true,...cursor});
    if (request !== messageRequest.current || targetRoom !== currentRoom.current) return;
    pageJump.current=jumpTo;
    setHistory(old=>mergePage(old,result,targetRoom,range));
    return result;
  }, []);
  useEffect(() => {
    setHistory(emptyHistory); setHighlight(''); setToast(null); setRepair(null); dragDepth.current = 0; setDragging(false);
    const target = (!searchTarget?.roomId || searchTarget.roomId===roomId) && searchTarget?.messageId;
    const around = target || firstUnread || positions.current.get(roomId)?.saved?.id;
    void loadMessages(around ? {around} : {}).catch(error=>{
      if (currentRoom.current!==roomId) return;
      if (around) void loadMessages({latest:true}).catch(e=>notify(errorText(e)));
      else notify(errorText(error));
    });
    return () => { messageRequest.current++; pageJump.current=null; };
  }, [roomId, loadMessages, notify, joined?.historyScope, joined?.shareHistory, joined?.allowExternalDownload, joined?.connectionStatus]);
  useEffect(() => {
    if (!data.activeRuns?.length) return;
    setRuns(old => { const next = { ...old }; for (const snapshot of data.activeRuns) {
      if (!snapshot.runId) continue;
      const previous = old[snapshot.runId];
      if (terminalStatuses.has(previous?.status)) continue;
      next[snapshot.runId] = previous
        ? { ...snapshot, ...previous, ...(previous.phase === 'awaiting_confirmation' && snapshot.phase && snapshot.phase !== 'awaiting_confirmation' ? { phase: snapshot.phase, detail: snapshot.detail } : {}) }
        : snapshot;
    } return next; });
  }, [data.activeRuns]);
  useEffect(() => {
    const reload=historyRefresh(refresh,loadMessages,currentRoom,error=>notify(errorText(error)));
    return subscribe(event => {
      if (event.type === 'partner_changed') {
        void refresh().catch(error => notify(errorText(error)));
        if (!event.roomId || event.roomId === currentRoom.current) {
          setHistory(emptyHistory);
          void loadMessages({latest:true}).catch(error => notify(errorText(error)));
        }
        return;
      }
      if (event.type === 'message' || event.choiceRecorded) { reload(event,false); return; }
      setRuns(old => reduceRunEvent(old, event));
      if (event.type === 'run_status' && terminalStatuses.has(event.status)) {
        reload(event,true);
        if (event.roomId === currentRoom.current && event.status === 'failed') {
          if (['attachment/vision-unsupported','knowledge/core-window'].includes(event.reason)) notify(errorText(event.reason));
          else showFailure(event, event.employeeId, true);
        }
        if (event.roomId === currentRoom.current && event.status === 'cancelled' && !coversCancellation?.(event.runId)) notify('已停止本次回复。');
      }
    });
  }, [refresh, loadMessages, notify, coversCancellation, showFailure]);
  const reading = useChatReading({ positions, startAtTop:steward && !messages.length, newer:ready && history.newer, onRead:obscured || expanded ? null : onRead, panel: deliveryBlocked ? 'detail' : null, roomId, firstUnread, messages, ready, active,
    layoutVersion: [steward && !hasModel, ...cards.map(item => item.key), ...currentRuns.map(run => run.runId)].join('|') });
  const outbox = useChatOutbox({ runs, data, onResult: (item, outcome) => {
    if (outcome.status === 'load-failed') { if (window.crewlink) notify('未能读取待发消息。'); return; }
    if (currentRoom.current !== item.roomId) return;
    if (outcome.status === 'failed') notify('排队消息发送失败，可在待发列表重试。');
    else if (outcome.status === 'checking') notify('发送结果待核实，请查看待发列表。');
    else if (outcome.status === 'sent') {
      if (outcome.partial) notify('消息已写入会话，请核对各位员工是否收到。');
      void loadMessages().catch(error => notify(errorText(error)));
    }
  } });
  const stored = useRef(new Map()), draggedItem = useRef(null);
  function savedDraft(value) {
    const record = draftRecord(value);
    if (value.recipients || value===draft) record.recipients = value.recipients ?? draftRecipients;
    if (value.originalBinding || (value===draft && includeImages)) record.vision = value.originalBinding ?? vision;
    return record;
  }
  useEffect(() => {
    if (!isDesktop || !roomId || closed) return;
    let live = true;
    void invoke('draft:read',{roomId}).then(async result => {
      if (!live || !result) return;
      if (result.paused) outbox.markPaused(roomId,result.pausedTargets);
      if (!result.draft || drafts[roomId]) return;
      const restored = restoreDraft(result.draft);
      if (restored.replyTo) restored.replyTo=await restoreReference(restored.replyTo);
      if (live && result.draft.unavailable?.length) notify(result.draft.unavailable.join('、')+'不可用，已恢复其余草稿。');
      if (live) setDrafts(old=>old[roomId] ? old : {...old,[roomId]:restored});
    }).catch(()=>{ if (live) notify('未能恢复本会话草稿。'); });
    return ()=>{live=false;};
  },[roomId,closed]);
  useEffect(() => {
    if (!isDesktop) return;
    for (const [id,value] of Object.entries(drafts)) {
      if (stored.current.get(id) === value) continue;
      stored.current.set(id,value);
      const content = value.text || value.attachments.length || value.replyTo;
      void invoke('draft:save',{roomId:id,...(content && {draft:savedDraft(value)})})
        .catch(()=>{ if (currentRoom.current===id) notify('草稿未能保存到本机。'); });
    }
  },[drafts]);
  const queued = outbox.items.filter(item => item.roomId === roomId);
  const queueAttention = outbox.items.filter(item => (closed || item.roomId !== roomId) && (outboxDestination(item, data) !== 'available' || ['failed', 'checking'].includes(item.status)));
  const visibleQueue = [...(!closed ? queued : []), ...queueAttention];
  const refreshAfterDecision = () => refresh().catch(error => {
    if (currentRoom.current === roomId) notify(errorText(error));
  });
  const shouldQueue = !peer && !remoteTargets.length && !humanPost && outbox.shouldQueue(roomId,resolvedTargets);
  useEffect(() => () => clearTimeout(highlightTimer.current), []);
  useLayoutEffect(() => {
    const input = textarea.current;
    if (!input) return;
    const resize = () => {
      input.style.height = 'auto';
      input.style.height = `${input.scrollHeight}px`;
      // Measuring at 'auto' briefly grows the viewport and Chromium clamps scrollTop.
      // Restore it now, before that queued scroll event can cancel following.
      reading.followLayout();
    };
    resize();
    if (voice.state || optimization.running) input.scrollTop = input.scrollHeight;
    if (typeof ResizeObserver === 'undefined') return;
    let width = input.getBoundingClientRect().width;
    const observer = new ResizeObserver(entries => {
      const next = entries[0].contentRect.width;
      if (next !== width) { width = next; resize(); }
    });
    observer.observe(input);
    return () => observer.disconnect();
  }, [draftText, roomId, selecting]);

  function showLatest() {
    if (ready && history.newer) void loadMessages({latest:true},{latest:true}).catch(error=>notify(errorText(error)));
    reading.latest();
  }
  function jump(messageId, block, query, resolved=false) {
    if (!reading.locate(messageId, block, query)) {
      if (!resolved && (history.older || history.newer)) {
        void loadMessages({around:messageId},{messageId,block,query}).catch(()=>notify('这条消息暂时不可见。'));
      } else notify('这条消息暂时不可见。');
      return;
    }
    setHighlight({messageId}); clearTimeout(highlightTimer.current); highlightTimer.current = setTimeout(() => setHighlight(''), 2200);
  }
  useLayoutEffect(()=>{
    const target=pageJump.current;
    if (!ready || !target) return;
    pageJump.current=null;
    if (target.latest) reading.latest();
    else jump(target.messageId,target.block,target.query,true);
  },[history,ready]);
  const lastSearch = useRef();
  useLayoutEffect(() => {
    if (active && ready && searchTarget && searchTarget !== lastSearch.current && (!searchTarget.roomId || searchTarget.roomId === roomId)) {
      lastSearch.current = searchTarget;
      jump(searchTarget.messageId, undefined, searchTarget.query);
    }
  }, [searchTarget, ready, active, roomId]);
  function quote(message,target) {
    const choices = [...deliveredPaths(message).map(relPath=>({kind:'project-file',relPath})),
      ...(message.attachments ?? []).filter(a=>a.kind==='file' && !a.transferStatus).map(a=>({kind:'attachment',attachmentId:a.id}))];
    const file = target ?? (!project && choices.length === 1 ? choices[0] : null);
    if (file && !peer) return referenceDelivery({...file,roomId,messageId:message.messageId},message);
    updateDraft(quoteOf(message, data, project)); textarea.current?.focus();
  }
  function openDelivery(target) { if (target.roomId === roomId) return openDocument(target,notify); }
  async function sourceMessage(messageId) {
    const local=messages.find(item=>item.messageId===messageId);
    if (local || !messageId) return local;
    const [row]=await invoke('chat:listMessages',{...selection,messageId});
    return row;
  }
  async function restoreReference(reference) {
    if (!reference) return null;
    const source=reference.messageId && await sourceMessage(reference.messageId);
    if (reference.messageId && !source) throw new Error('chat/message-unavailable');
    const quote = source ? quoteOf(source,data,project).replyTo : {senderName:'项目文件'};
    if (reference.delivery) {
      const target=fileTarget({...reference.delivery,roomId,messageId:reference.messageId});
      const version=await invoke('delivery:resolve',target);
      quote.excerpt=version.name+' · 第 '+version.versionNumber+' 版';
    }
    return {...quote,...reference};
  }
  async function referenceDelivery(target,message) {
    try {
      const {versionId,versionNumber,name} = await invoke('delivery:resolve', fileTarget(target));
      if (currentRoom.current === target.roomId) actions.current.applyReference(target,message,versionId,versionNumber,name);
    } catch (error) { notify(errorText(error)); }
  }
  useEffect(() => {
    if (!fileReference || fileReference.roomId !== roomId) return;
    setFileReference(null);
    if (fileReference.messageId) {
      void sourceMessage(fileReference.messageId).then(source => {
        if (currentRoom.current !== fileReference.roomId) return;
        if (!source) return notify('原消息已不可用');
        return referenceDelivery(fileReference, source);
      }).catch(error => notify(errorText(error)));
    } else void referenceDelivery(fileReference);
  },[fileReference,roomId]);
  function applyReference({kind,relPath,attachmentId},message,versionId,versionNumber,name) {
    if (closed || sendLock.current || stageLock.current) return;
    const attachment = message?.attachments?.find(item => item.id === attachmentId);
    let attachments;
    try { attachments = attachment ? appendAttachments(draft.attachments, [attachment]) : draft.attachments; }
    catch { notify(`草稿已达到 ${CHAT_LIMITS.attachments} 个附件。`); return; }
    const quote = message ? quoteOf(message,data,project) : {replyTo:{senderName:'项目文件'}};
    const delivery = {kind,versionId,...(relPath ? {relPath} : {attachmentId})};
    updateDraft({...quote,replyTo:{...quote.replyTo,delivery,excerpt:name+' · 第 '+versionNumber+' 版'},attachments});
    textarea.current?.focus();
  }
  async function attachMarkdown(text) {
    if (draft.attachments.length >= CHAT_LIMITS.attachments) throw new Error('attachment/too-many');
    return invoke('chat:stageMarkdown',{ ...selection, text });
  }
  async function stage(files, paste = false, markdown) {
    if (stageLock.current || sendLock.current || closed) return;
    const location = { ...selection }, targetRoom = roomId, slots = CHAT_LIMITS.attachments - draft.attachments.length;
    stageLock.current = true; setStaging(true);
    const added = [], failures = [];
    try {
      if (markdown) {
        added.push(await attachMarkdown(markdown));
      } else if (files) {
        if (!slots) throw new Error('attachment/too-many');
        // File handles must be captured while the paste/drop event is still live.
        const entries = files.map(file => {
          let path;
          try { path = window.crewlink?.getPathForFile?.(file); } catch { /* virtual clipboard file */ }
          return { file, path };
        });
        if (paste && (!entries.length || entries.some(entry => !entry.path))) {
          // A clipboard thumbnail can accompany the actual file list. Import the list once.
          const filesOnly = entries.some(({ file }) => /^image\/(png|jpeg|jpg|webp|gif)$/i.test(file.type));
          try {
            const result = await invoke('chat:pasteClipboard', { ...location, limit: slots, filesOnly });
            added.push(...result.attachments);
            failures.push(...result.failures);
          } catch (error) {
            // A failed native read need not discard image bytes already provided by Chromium.
            if (!filesOnly || !error.message.includes('attachment/clipboard-unavailable')) throw error;
          }
          if (added.length || failures.length) {
            const names = [...added, ...failures].map(item => item.name);
            for (let i = entries.length - 1; i >= 0; i--) {
              const { file, path } = entries[i];
              const match = names.indexOf(file.name);
              if (match >= 0) names.splice(match, 1);
              if (!path || match >= 0) entries.splice(i, 1);
            }
          }
        }
        for (const { file, path } of entries) {
          try {
            if (added.length >= slots) throw new Error('attachment/too-many');
            if (file.size > 50 * 1024 * 1024) throw new Error('attachment/too-large');
            if (path) {
              added.push(await invoke('chat:stageAttachment', { ...location, path }));
            } else if (paste && /^image\//i.test(file.type)) {
              const mime = file.type.toLowerCase();
              if (!/^image\/(png|jpeg|jpg|webp|gif)$/.test(mime)) throw new Error('attachment/unsupported-type');
              const dataBase64 = bytesToBase64(await file.arrayBuffer());
              added.push(await invoke('chat:stageImageBytes', { ...location, mime, ...(file.name ? { name: file.name } : {}), dataBase64 }));
            } else throw new Error('attachment/clipboard-invalid');
          } catch (error) { failures.push({ name: file.name, code: error.message }); }
        }
      } else {
        const result = await invoke('chat:pickAttachments', location);
        if (result.cancelled) return;
        added.push(...result.attachments.slice(0, slots));
        failures.push(...(result.failures ?? []));
        for (const file of result.attachments.slice(slots)) failures.push({ name: file.name, code: 'attachment/too-many' });
      }
      if (failures.length) notify(`${failures.length} 个附件未添加。${failures[0].name} ${errorText(new Error(failures[0].code))}`);
      else {
        const failed = added.find(file=>file.extractionError);
        if (failed) notify(failed.extractionError);
      }
    } catch (error) {
      // We prevented the native paste. Preserve the text even when storage or the attachment quota fails.
      if (markdown) setDrafts(old => {
        const before = old[targetRoom] ?? emptyDraft;
        return {...old,[targetRoom]:patchDraft(before,{text:before.text + markdown})};
      });
      notify(errorText(error));
    }
    finally {
      if (added.length) setDrafts(old => {
        const before = old[targetRoom] ?? emptyDraft;
        const attachments = appendAttachments(before.attachments,added.slice(0,CHAT_LIMITS.attachments-before.attachments.length));
        // Keep pasted mentions visible and editable before sending to a group.
        const mentions = markdown && project && privateRoom && !before.text.trim()
          ? extractMentionedEmployeeIds(markdown,available) : [];
        const text = [...(markdown && project && !before.text.trim() && mentionsAll(markdown) ? ['@所有人'] : []),
          ...mentions.map(id=>'@'+available.find(person=>person.id===id).name)].join(' ');
        return {...old,[targetRoom]:patchDraft(before,{attachments,...(text && {text:text+' '})})};
      });
      stageLock.current = false; setStaging(false);
    }
  }
  function handlePaste(event) {
    if (closed || sending || optimization.running || stageLock.current) return;
    const clipboard = event.clipboardData;
    const files = Array.from(clipboard?.files ?? []);
    // Chromium can assign different lastModified timestamps to the same pasted image.
    // Match one occurrence at a time so two identical selections remain two files.
    const unmatched = [...files];
    for (const item of clipboard?.items ?? []) {
      if (item.kind !== 'file') continue;
      const file = item.getAsFile?.();
      if (!file) continue;
      const index = unmatched.findIndex(other => other === file ||
        (other.name === file.name && other.size === file.size && other.type === file.type));
      if (index >= 0) unmatched.splice(index, 1);
      else files.push(file);
    }
    const plain = clipboard?.getData?.('text/plain');
    if (!files.length && plain && !clipboard.types?.includes('Files') && !/^file:\/\//im.test(clipboard.getData('text/uri-list'))) {
      if (!peer && !joined && !hostWithPartners && isDesktop && isLongText(plain)) {
        event.preventDefault();
        void stage(null, true, plain);
      }
      return;
    }
    if (files.length || window.crewlink) {
      event.preventDefault?.();
      void stage(files, true);
    }
  }
  const steerImages = includeImages && images.length===draft.attachments.length;
  const steering = !targetChanged && !external && !draft.replyTo && (!draft.attachments.length || steerImages) && resolvedTargets.length===1
    && currentRuns.find(run=>run.employeeId===resolvedTargets[0] && run.phase!=='awaiting_confirmation' && run.phase!=='queued');
  function prepareSubmission(targets,snapshot) {
    const submission = trigger => remoteTargets.length
      ? { ...chatSubmission(selection, [], snapshot, trigger), remoteEmployeeIds:remoteTargets }
      : { ...chatSubmission(selection, targets, snapshot, trigger),
          ...(humanPost && externalIds.length && {externalMentionIds:externalIds}) };
    const key = JSON.stringify(submission(null));
    const previous = directAttempts.current.get(roomId);
    const trigger = previous?.key === key ? previous.trigger : crypto.randomUUID();
    directAttempts.current.set(roomId,{key,trigger});
    return {roomId,selection,targets,draft:snapshot,payload:submission(trigger)};
  }
  async function recordSubmission(item) {
    if (!isDesktop || draft.text!==item.draft.text) return;
    await invoke('draft:save',{roomId:item.roomId,draft:{...savedDraft(item.draft),recipients:item.payload.externalMentionIds ?? item.targets,
      triggerMessageId:item.payload.triggerMessageId}}).catch(()=>notify('未能保存发送记录，请核对会话后再重试。'));
  }
  async function steer() {
    if (!steering || sendLock.current || stageLock.current || (!draft.text.trim() && !steerImages)) return;
    sendLock.current = true; setSending(true);
    const item=prepareSubmission(resolvedTargets,steerImages ? {...draft,vision,sendOriginal:true} : draft);
    try {
      await recordSubmission(item);
      // A correction belongs to this run only. Paused work in the same room
      // stays paused, and a stopped run must not turn a photo into a new job.
      const outcome=await submitChatMessage(item,steering.runId);
      const refused=String(outcome.error?.code ?? outcome.error?.message ?? '').includes('run/not-active');
      // An uncertain response can only be reconciled by the original trigger.
      if (refused && !steerImages) {
        const queued=await outbox.enqueue(item);
        if (!['saved','sent'].includes(queued.status)) throw new Error('outbox/conflict');
      } else if (!['sent','recorded'].includes(outcome.status)) throw outcome.error;
      directAttempts.current.delete(roomId);
      setDrafts(old=>old[roomId]===draft ? {...old,[roomId]:{...emptyDraft,target:draft.target}} : old);
      if (roomId===currentRoom.current) {
        if (refused) notify('补充已排入下一轮。');
      }
    } catch {
      if (currentRoom.current===roomId) notify('暂时不能插话，草稿已保留。');
    } finally { sendLock.current=false; setSending(false); }
  }
  async function controlChain(runId,action) {
    try {
      const root = runs[runId]?.chainRootId;
      const related = currentRuns.filter(run => run.runId===runId || (root && run.chainRootId===root));
      // A queued handoff may be waiting behind an unrelated job owned by that employee.
      const targets = new Set(related.map(run=>run.employeeId).filter(Boolean));
      if (!related.length) {
        const waiting = cards.find(item=>item.runId===runId);
        if (waiting?.employeeId) targets.add(waiting.employeeId);
      }
      for (const run of currentRuns) if (run.phase!=='queued' && !related.includes(run)) targets.delete(run.employeeId);
      const pause = action==='stop' && (!project || targets.size) ? outbox.pause(roomId,true,project ? [...targets] : undefined) : null;
      await Promise.all([pause,invoke('chat:chain',{runId,action})]);
      if (currentRoom.current===roomId) notify(action==='pause'?'当前回复完成后不再接力。':'已停止当前工作。');
    } catch (error) { notify(errorText(error)); }
  }
  async function stopRuns(targets) {
    const recipients = [...new Set(targets.map(run=>run.employeeId).filter(Boolean))];
    try { await Promise.all([outbox.pause(roomId,true,recipients), ...targets.map(run => invoke('chat:cancelRun', { runId: run.runId }))]); }
    catch (error) { notify(errorText(error)); }
  }
  const converted = useRef(new WeakMap());
  async function send() {
    if (voice.state || optimization.running) return;
    const {text} = draft;
    const targets = peer ? [] : resolvedTargets;
    if (sendLock.current || stageLock.current || (!text.trim() && !draft.attachments.length) || closed || queuedDrafts.current.get(draft)?.has(roomId)) return;
    if (ambiguous) { notify('有同名成员，请从 @ 列表中选择。'); return; }
    if (remoteTargets.length && remoteTargets.length !== targets.length) { notify('请分开发送给本方员工和对方员工。'); return; }
    if (targetChanged) { notify('收件人已变化，请先核对当前收件人。'); return; }
    if (!peer && !hasModel) {
      if (missingModel) notify(`${missingModel.name} 尚未配置可用模型，消息已保留。`);
      updateDraft({ text }); configureModel(); return;
    }
    if (hasImages && !humanPost && !includeImages && (!project || serviceChanged)) {
      notify(serviceChanged ? '看图服务或收件人已变化，请核对后重新添加图片。'
        : !withinLimits ? '请使用 PNG、JPEG 或 WebP 图片，单次合计不超过 50 MB。'
        : '图片需要发给不含外部成员的会话中的一位本方员工。');
      return;
    }
    const targetRoom = roomId;
    const snapshot = { ...draft, text, ...(hasImages && {sendOriginal:includeImages}), ...(includeImages ? {vision} : {}) };
    let item;
    function clearDraft() {
      directAttempts.current.delete(targetRoom);
      setDrafts(old => (old[targetRoom] ?? emptyDraft)===draft ? { ...old, [targetRoom]: { ...emptyDraft, target:joined ? '' : snapshot.target } } : old);
      if (currentRoom.current === targetRoom) setCaret(0);
    }
    async function queueItem(retryAfter) {
      try {
        const outcome = await outbox.enqueue({ ...item, retryAfter });
        if (outcome.status === 'saved' || outcome.status === 'sent') {
          const rooms = queuedDrafts.current.get(draft) ?? new Set();
          rooms.add(targetRoom);
          queuedDrafts.current.set(draft, rooms);
          clearDraft();
        }
      } catch {
        if (currentRoom.current === targetRoom) notify('待发消息保存失败，草稿已保留。');
      }
    }
    sendLock.current = true; setSending(true); notify(''); setRepair(null);
    try {
      if (!peer && !joined && !hostWithPartners && isDesktop && isLongText(text)) {
        // Retain the attachment identity on uncertain sends, just like a file picked by hand.
        let attachment = converted.current.get(draft);
        if (!attachment) {
          attachment = await attachMarkdown(text);
          converted.current.set(draft, attachment);
        }
        snapshot.attachments = appendAttachments(draft.attachments,[attachment]);
        const broadcast = project && mentionsAll(text) ? ['@所有人', ...namedRecipients.map(name=>'@'+name)] : [];
        snapshot.text = [...broadcast, privateRoom ? skillMarkers(text) : ''].filter(Boolean).join(' ');
      }
      item = prepareSubmission(targets,snapshot);
      await recordSubmission(snapshot.text === text ? item : {...item, draft});
      if (!peer && !remoteTargets.length && !humanPost && outbox.shouldQueue(targetRoom,targets)) { await queueItem(); return; }
      const outcome = await submitChatMessage(item);
      if (outcome.status === 'busy' && remoteTargets.length) { notify('对方员工正忙，请稍后重试。'); return; }
      if (outcome.status === 'busy' && !peer) { await queueItem(Date.now() + 1400); return; }
      if (outcome.status === 'failed') {
        if (currentRoom.current === targetRoom && (peer || remoteTargets.length ||
          !showFailure(outcome.error, targets.length === 1 ? targets[0] : undefined))) notify(errorText(outcome.error));
        return;
      }
      clearDraft();
      if (currentRoom.current === targetRoom) {
        if (outcome.response?.pending) notify('等待对方确认安排。');
        else if (outcome.status === 'recorded') notify('消息已写入会话，请查看实际回复。');
        else if (outcome.response?.skippedEmployeeIds?.length) notify('部分员工尚未收到，请查看各员工的回复。');
        void loadMessages().catch(error => notify(errorText(error)));
      }
    } catch (error) { if (currentRoom.current === targetRoom) notify(errorText(error)); }
    finally { sendLock.current = false; setSending(false); if (currentRoom.current === targetRoom) textarea.current?.focus(); }
  }

  const pinIds = preferences?.pinnedMessages?.find(item => item.roomId === roomId)?.messageIds ?? emptyPins;
  const pinnedMessages = useMemo(() => {
    if (!pinIds.length) return [];
    const byId = new Map([...(ready ? history.pins ?? [] : []),...messages].map(message => [message.messageId,message]));
    return pinIds.map(id=>byId.get(id)).filter(Boolean);
  }, [messages,pinIds,history.pins,ready]);
  const savingPins = useRef(false);
  async function savePins(messageIds) {
    if (savingPins.current || !savePreferences) return;
    savingPins.current = true;
    const rest = (preferences?.pinnedMessages ?? []).filter(item => item.roomId !== roomId);
    try { await savePreferences({ pinnedMessages: messageIds.length ? [...rest, { roomId, messageIds }] : rest }); }
    catch (error) { notify(errorText(error)); }
    finally { savingPins.current = false; }
  }
  function togglePin(messageId) {
    const ids = pinnedMessages.map(item => item.messageId);
    if (ids.includes(messageId)) return savePins(ids.filter(id => id !== messageId));
    return savePins([...ids, messageId]);
  }
  function movePin(messageId, neighborId) {
    const ids = pinnedMessages.map(item => item.messageId);
    const from = ids.indexOf(messageId), to = ids.indexOf(neighborId);
    if (from < 0 || to < 0) return;
    [ids[from], ids[to]] = [ids[to], ids[from]];
    return savePins(ids);
  }

  const [sidePanel,setSidePanel]=useState(null);
  // Capture is tied to its source room, independently of the visible drawer.
  const [meetingSession, setMeetingSession] = useState(null);
  const [capturing, setCapturing] = useState(false);
  // A new macOS window or reloaded renderer can rejoin a main-process recording.
  useEffect(() => {
    const id = data.recordingRoomId;
    if (!id) return;
    const employee = data.employees.find(person => roomOf({ employeeId: person.id }) === id);
    const selection = employee ? { employeeId: employee.id } : { projectId: id };
    setMeetingSession(current => current ?? { roomId: id, selection });
  }, [data.recordingRoomId]);
  const drawerTrigger = useRef(), toolTrigger = useRef(), imagePicker = useRef();
  const [toolRoom, setToolRoom] = useState(null);
  const toolsOpen = active && !obscured && toolRoom === roomId;
  useEffect(()=>{setToolRoom(null);}, [roomId, active, obscured]);
  function dismissDrawer() {
    const trigger = drawerTrigger.current;
    const source = sidePanel?.sources?.[0]?.messageId;
    setSidePanel(null);
    requestAnimationFrame(() => {
      if (document.querySelector('.chat-drawer:not(.drawer-exit), dialog[open]')) return;
      const article = [...(reading.scroll.current?.querySelectorAll('[data-message-id]') ?? [])]
        .find(node=>node.dataset.messageId===source);
      const fallback = source ? article?.querySelector('.message-actions button') ?? article : toolTrigger.current;
      (trigger?.isConnected && trigger.getClientRects().length ? trigger : fallback)?.focus({preventScroll:true});
    });
  }
  function showDrawer(panel) {
    drawerTrigger.current = document.activeElement?.closest('button');
    onOpenDelivery?.(panel.roomId);
    setSidePanel(panel);
  }
  function openMeeting() {
    const session = capturing && meetingSession ? meetingSession : { roomId, selection };
    if (!active || session.roomId !== roomId) openRoom?.(session.selection);
    setMeetingSession(session);
    showDrawer({ type: 'meeting', roomId: session.roomId });
  }
  const inMeetingRoom = meetingSession?.roomId === roomId;
  const drawerVisible = sidePanel?.roomId === roomId && active && !deliveryBlocked;
  const openDiscussion = sources => showDrawer({ type: 'discussion', roomId, sources });
  const retryDiscussion = (message, changeModel) => showDrawer({
    type: 'discussion', roomId, sources: [message], retry: changeModel ? 'change' : 'same',
  });
  async function resumeTask(message, {runId,employeeId}, textOnly) {
    if (textOnly) return showDrawer({type:'discussion',roomId,sources:[message],retry:'original',employeeId});
    try {
      await invoke('chat:continueRun',{roomId,runId});
      setHistory(old=>old.roomId!==roomId ? old : {...old,messages:old.messages.map(row=>
        row.messageId===message.messageId ? {...row,failures:row.failures?.filter(f=>f.runId!==runId)} : row)});
    } catch (error) {
      if (currentRoom.current===roomId) notify(errorText(error));
    }
  }
  const [manageCommands, setManageCommands] = useState(false), [commandsExplicit, setCommandsExplicit] = useState(false), [commandDismissed, setCommandDismissed] = useState(false), [commandIndex, setCommandIndex] = useState(0);
  const commandToken = draft.text.slice(0, caret ?? draft.text.length).match(/(?:^|\s)(\/[^\s/]*)$/u)?.[1];
  const [search, setSearch] = useState('');
  const commandsOpen = Boolean(savePreferences && active && !obscured && !closed && !sending && !optimization.running &&
    !voice.state && !manageCommands && !mentionOpen && (commandsExplicit || commandToken && !commandDismissed));
  const commandQuery = commandsExplicit ? search : commandToken?.slice(1) ?? '';
  const commandTarget = resolvedTargets[0] ?? recipient?.id;
  const canOrganize = commandsOpen && privateRoom && isDesktop && Boolean(openKnowledge);
  const schedule = () => openSchedules?.({roomId,targetType:project ? 'project' : 'dm',
    employeeId:textMentions[0] ?? recipient?.id});
  function closeCommands() {
    setCommandDismissed(true);
    setCommandsExplicit(false);
    setSearch('');
  }
  function optimize(text) {
    closeCommands();
    if (canOptimize && !sending && !staging && !voice.state) void optimization.start(text, commandTarget, draft.attachments);
  }
  const tokenEnd = caret ?? draft.text.length;
  const activeToken = commandsOpen && !commandsExplicit ? commandToken : undefined;
  const commandDraft = activeToken ? draft.text.slice(0,tokenEnd - activeToken.length) + draft.text.slice(tokenEnd) : draft.text;
  const visibleCommands = commandsOpen ? composerCommands({
    skills:data.skills, quickCommands:preferences?.quickCommands, internal:privateRoom,
    query:commandQuery, text:draft.text, manage:() => setManageCommands(true),
    actions:[
      { name:'压缩', icon:'memory', description:'整理前文，保留原消息', keywords:'上下文 记忆 compact', run:canOrganize && (()=>openKnowledge(commandTarget)) },
      { name:'润色提问', icon:'optimize', keywords:'润色 改写 prompt', disabled:!commandDraft.trim() || staging, run:canOptimize && optimize },
      { name:'MCP', icon:'plug', keywords:'工具 服务', run:openSettings && (()=>openSettings('MCP 与工具权限')) },
      { name:'用量', icon:'chart', keywords:'统计 token usage', run:openSettings && (()=>openSettings('用量统计')) },
      { name:'讨论', icon:'message', keywords:'单独讨论', run:isDesktop && hasModel && (()=>openDiscussion([])) },
      { name:'会议', icon:'mic', keywords:'录音 纪要', run:isDesktop && (()=>openMeeting()) },
      { name:'定时', icon:'clock', keywords:'定时任务', run:openSchedules && schedule },
    ],
  }) : [];
  const exact = visibleCommands.findIndex(command => command.id?.toLowerCase() === commandQuery.toLowerCase() || command.name.toLowerCase() === commandQuery.toLowerCase());
  useEffect(() => { setCommandDismissed(false); }, [commandToken, roomId]);
  useEffect(() => { setCommandIndex(Math.max(0,exact)); }, [commandQuery, roomId, exact]);
  useEffect(() => { setCommandsExplicit(false); setSearch(''); if (!active) setManageCommands(false); }, [roomId, active]);
  function chooseCommand(command) {
    if (command.disabled) return;
    const { text, caret:nextCaret } = editCommand(draft.text, tokenEnd, activeToken, command);
    if (text !== draft.text) updateDraft({ text });
    closeCommands();
    setCaret(nextCaret);
    textarea.current?.focus();
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => textarea.current?.setSelectionRange(nextCaret, nextCaret));
    command.run?.(text);
  }
  function handleSendKeys(event) {
    if (optimization.running) {
      if (event.key === 'Escape') optimization.cancel();
      return;
    }
    if (voice.state || event.nativeEvent?.isComposing || event.nativeEvent?.keyCode === 229) return;
    if (commandsOpen) {
      if (event.key === 'Escape') { event.preventDefault(); closeCommands(); textarea.current?.focus(); }
      if (event.key === 'Tab') closeCommands();
      if (visibleCommands.length && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
        event.preventDefault();
        setCommandIndex(index => (index + (event.key === 'ArrowDown' ? 1 : visibleCommands.length - 1)) % visibleCommands.length);
      }
      if (shouldSendOnEnter(event)) { event.preventDefault(); if (visibleCommands.length) chooseCommand(visibleCommands[commandIndex % visibleCommands.length]); }
      return;
    }
    if ((peer || hasModel) && !mentionOpen && shouldSendOnEnter(event)) { event.preventDefault(); void send(); }
  }

  const latestSent = useMemo(() => messages.findLast(message => authorOf(message, data).mine), [messages,data]);
  const marker = reading.display.marker ?? firstUnread;
  const day = new Date().toDateString();
  function restoreToComposer(nextDraft) {
    if (sending || staging || draft.text || draft.attachments.length || draft.replyTo) { notify('请先处理输入框里的草稿。'); return false; }
    updateDraft(nextDraft);
    setCaret(nextDraft.text.length);
    textarea.current?.focus();
    return true;
  }
  function editMessage(message) {
    restoreToComposer({ text: message.text ?? '', attachments: message.attachments ?? [], replyTo: message.replyTo ?? null });
  }
  async function restoreQueued(item) {
    if (sendLock.current || stageLock.current || draft.text || draft.attachments.length || draft.replyTo) { notify('请先处理输入框里的草稿。'); return; }
    sendLock.current = true; setSending(true);
    try {
      const replyTo=await restoreReference(item.draft.replyTo);
      await outbox.remove(item);
      updateDraft({ ...item.draft, replyTo });
      if (currentRoom.current === item.roomId) {
        setCaret(item.draft.text.length);
      }
    } catch { notify('暂时无法退回草稿，请检查队列后重试。'); }
    finally { sendLock.current = false; setSending(false); if (currentRoom.current === item.roomId) textarea.current?.focus(); }
  }
  async function discardQueued(item) {
    try { await outbox.remove(item); }
    catch { notify('暂时无法移除，请检查队列后重试。'); }
  }
  async function copyQueued(item) {
    try { await copyText(item.draft.text); notify('待发正文已复制。'); }
    catch { notify('未能复制待发正文。'); }
  }
  function selectCard(next) {
    if (card && expanded) setExpandedCard(next.key);
    setSelectedCards(old => new Map(old).set(roomId, next.key));
  }
  function setAnswer(change) {
    if (!confirmations.isPending(card)) return;
    setAnswers(old => new Map(old).set(card.key, change(old.get(card.key) ?? emptyAnswer)));
  }
  // Keep the history tree stable while typing or streaming. Actions still use
  // the latest draft, scroll position and room handlers of the committed view.
  const actions = useRef();
  useLayoutEffect(() => {
    actions.current = { applyReference, quote, jump, editMessage, togglePin, openDiscussion, retryDiscussion, resumeTask, openDelivery, openPerson, openRoom };
  });
  const canPin = project?.status === 'active' && Boolean(savePreferences);
  const historyContent = useMemo(() => {
    const pins = new Set(pinIds);
    const members = new Set(project?.members.map(member => member.principalId));
    const openAuthor = personId => { setSidePanel(null); actions.current.openPerson?.(personId); };
    const references = { match, open:target => {
      if (target.employeeId) openAuthor(target.employeeId);
      else if (target.projectId) { setSidePanel(null); actions.current.openRoom({ projectId:target.projectId }); }
      else actions.current.openDelivery({...target,roomId});
    } };
    const onJump = (...args) => actions.current.jump(...args);
    const onEdit = message => actions.current.editMessage(message);
    const onPin = id => actions.current.togglePin(id);
    const onDiscuss = sources => actions.current.openDiscussion(sources);
    const onRetry = (...args) => actions.current.retryDiscussion(...args);
    const onDeliveryOpen = target => actions.current.openDelivery(target);
    return messages.map((message,index) => {
      if (message.role === 'system' && message.systemEvent === 'member_joined')
        return <div key={message.messageId} data-message-id={message.messageId} className="message-time-divider">{message.text}</div>;
      const { time, grouped, unread } = messageRhythm(messages[index-1],message,marker);
      return <Fragment key={message.messageId}>
        {time && <div className="message-time-divider">{time}</div>}
        {unread && <div className="new-message-divider">以下为新消息</div>}
        <Message initiallyExpanded={!history.newer && index===messages.length-1} onAuthor={members.has(message.authorPrincipalId) ? openAuthor : undefined} references={references} grouped={grouped} message={message} onAction={onMessageAction} data={data} external={external}
          onQuote={(...args)=>actions.current.quote(...args)} onJump={onJump} notify={notify} highlighted={highlight?.messageId === message.messageId ? highlight : null}
          onDeliveryOpen={onDeliveryOpen} selected={selecting ? selectionMode.ids.has(message.messageId) : undefined} onSelect={toggleMessage}
          downloadBlocked={Boolean(project?.joinedLinkId && (joined?.allowExternalDownload === false || project.allowExternalDownload === false))}
          onForward={id => setSelectionMode({roomId, ids:new Set([id]), forwarding:true})}
          onRetry={privateRoom && message.role === 'assistant' && message.runId && message.authorPrincipalId?.startsWith('local:') ? onRetry : undefined}
          onResume={privateRoom && message.failures?.length ? (...args)=>actions.current.resumeTask(...args) : undefined}
          onDiscuss={privateRoom ? onDiscuss : undefined} onPin={canPin ? onPin : undefined}
          pinned={pins.has(message.messageId)} onEdit={!closed && latestSent === message ? onEdit : undefined} />
      </Fragment>;
    });
  }, [messages,history.newer,roomId,marker,day,pinIds,match,onMessageAction,data,external,project,joined,notify,highlight,selecting,selectionMode,privateRoom,canPin,closed,latestSent]);
  const failedPerson = repair && (data.employees.find(person => person.id === repair.employeeId) ?? employee);
  const failedAccount = failedPerson && employeeModelConfig(failedPerson, data).account;
  const [adding, setAdding] = useState(false);
  async function addColleague(person) {
    if (adding || !emptyGroup || !ownsProject(project)) return;
    setAdding(true);
    try {
      const colleague = person.id ? person : await invoke('employee:applyTemplate', {templateKey:person.key});
      await invoke('project:addMember', {projectId:project.id, employeeId:colleague.id, role:'executor'});
    } catch (error) { notify(errorText(error)); }
    finally {
      try { await refresh(); } catch (error) { notify(errorText(error)); }
      setAdding(false);
    }
  }
  const vacant = ready && !currentRuns.length && !cards.length && !result &&
    (!messages.length || (joined && messages.every(message => message.systemEvent === 'member_joined')));
  const suggestions = !vacant ? [] : steward ? ['写一封周报催交通知', '帮我拉一个文案和数据分析群', '帮我核对表格里的重复项和合计数']
    : project ? available.slice(0,3).map(person => `@${person.name} ${starterPrompts(person)[0]}`)
    : employee ? starterPrompts(employee) : [];
  const name = project?.name ?? peer?.name ?? employee?.name;
  return <><section className="conversation" aria-label="沟通区"
    onDragEnter={event => { if ([...event.dataTransfer.types].includes('Files')) { event.preventDefault(); dragDepth.current++; if (!closed && !selecting) setDragging(true); } }}
    onDragOver={event => { if ([...event.dataTransfer.types].includes('Files')) { event.preventDefault(); event.dataTransfer.dropEffect = selecting || closed || staging || sending ? 'none' : 'copy'; } }}
    onDragLeave={event => { event.preventDefault(); if (--dragDepth.current <= 0) { dragDepth.current = 0; setDragging(false); } }}
    onDrop={event => { event.preventDefault(); dragDepth.current = 0; setDragging(false); if (!selecting && event.dataTransfer.files.length) void stage([...event.dataTransfer.files]); }}>
    {project?.status === 'active' && <div inert={expanded ? true : undefined}><PinnedMessages key={roomId} messages={pinnedMessages} onJump={jump} onToggle={togglePin} onMove={movePin} /></div>}
    <div key={roomId} className="messages" ref={reading.scroll} onScroll={reading.onScroll}>
      {vacant && steward && <WelcomeSteps/>}
      {vacant && (!steward || hasModel) &&
        <div className={joined ? 'chat-welcome joined-welcome' : steward ? 'chat-welcome steward-greeting' : 'chat-welcome'}>
          {project ? <GroupAvatar project={project} employees={data.employees} userProfile={data.userProfile} outgoingLinks={data.outgoingLinks} size={64} /> : <Avatar {...(employee ?? peer ?? {})} name={name} large />}
          <h2>{project ? project.name : name}</h2>
          {joined ? !joined.shareHistory && <p>已加入外部项目，仅同步加入后的新消息</p>
            : emptyGroup && ownsProject(project) ? <>
              <p>选一位 AI 同事进群，马上开始分工</p>
              <div className="quick-prompts popular-roles">{popularColleagues(data).slice(0,3).map(person =>
                <button className="prompt-chip" key={person.id ?? person.key} disabled={adding} onClick={()=>addColleague(person)}>
                  <Avatar name={person.name} avatarPreset={person.avatarPreset} avatarTone={person.avatarTone} avatarImage={person.avatarImage} size={28}/>{person.name}<span>{person.id ? '加入群聊' : '聘用并加入'}</span>
                </button>)}</div>
            </> : !peer && <>
              {steward ? <p>你好，我是你的管家。选一句试试，或把文件拖进来，告诉我想要什么结果。</p>
                : !project && <p>{templateDescriptions[employee?.templateKey] || employeeRole(employee)}</p>}
              <div className="quick-prompts">{suggestions.map(text =>
                <button className="prompt-chip" key={text} disabled={closed || sending || staging || optimization.running || !!voice.state}
                  onClick={()=>prefill(text)}>{text}<Icon name="chevron" size={12}/></button>)}</div>
            </>}
        </div>}
      {ready && history.older && <button className="quiet-button history-page" onClick={()=>loadMessages({before:history.messages[0].seq}).catch(error=>notify(errorText(error)))}>加载更早消息</button>}
      <div ref={reading.content} className="message-history">{historyContent}</div>
      {ready && history.newer && <button className="quiet-button history-page" onClick={()=>loadMessages({after:history.messages.at(-1).seq}).catch(error=>notify(errorText(error)))}>加载后续消息</button>}
      {ready && steward && !(hasModel && repair) && <StewardSetup data={data} employee={employee} hasModel={hasModel} latest={messages.at(-1)?.messageId} refresh={refresh}
        onReady={()=>textarea.current?.focus()}/>}
    </div>
    <div className="composer-area">
      <InteractionDock cards={cards} card={card} expanded={expanded} active={active} focusRequest={confirmationTarget} returnFocus={composer}
        selectCard={selectCard} expand={() => { selectCard(card); setExpandedCard(card.key); }} collapse={() => setExpandedCard(null)}
        answer={answers.get(card?.key) ?? emptyAnswer} setAnswer={setAnswer} employees={data.employees} {...submission?.get(card?.key)}
        decide={decision => decide(card, decision, refreshAfterDecision)}
        respond={answer => submitConfirmation(card, 'interaction:respond', { interactionId: card.id, ...answer }, 'answered')}
        cancel={() => controlChain(card.runId,'stop')} />
      {repair && !expanded && <div className="model-repair" role="alert">
        <span>{repair.text}</span>
        <button type="button" className="secondary-button" onClick={()=>failedAccount && editKey ? editKey(failedAccount) : openModels()}>修改密钥</button>
        <button type="button" className="secondary-button" onClick={()=>failedPerson && (failedPerson.providerAccountId || failedPerson.modelId) && configureEmployee ? configureEmployee(failedPerson) : openModels()}>换模型</button>
        <button type="button" className="icon-button" aria-label="关闭模型提示" onClick={()=>setRepair(null)}><Icon name="close" size={14}/></button>
      </div>}
      {result && !handled(result.status) ? <div className="composer-toast confirmation-feedback" role="status" key={`${result.key}:${result.time}`}>
        <strong>{feedbackLabels[result.status]}</strong><span title={result.label}>{result.label}</span>
      </div> : !expanded && toast && <Toast className="composer-toast" key={toast.id}>{toast.text}</Toast>}
      {result && revocable === result && <button className="text-button dock-revoke" title={result.label} onClick={async () => {
          setRevocable(null);
          try {
            const message = await confirmations.revoke(result);
            if (currentRoom.current === roomId) notify(message);
            await refresh();
          }
          catch (error) { notify(errorText(error)); }
          finally { dismissFeedback(result); }
      }}>撤销授权</button>}
      {!expanded && (!reading.display.following || reading.display.canReturn) && <div className="chat-reading-actions" aria-label="阅读定位">
        {reading.display.clipped && <button className="quiet-button" onClick={() => jump(reading.display.clipped, 'start')}>本条开头</button>}
        {reading.display.canReturn && <button className="quiet-button" onClick={reading.goBack}>返回原处</button>}
        {!reading.display.following && <button className="quiet-button" onClick={showLatest}>{reading.display.count ? `↓ ${reading.display.count} 条新消息` : '↓ 回到底部'}</button>}
      </div>}
      {outbox.paused[roomId] && <div className="row spread"><small>{Array.isArray(outbox.paused[roomId]) ?
        outbox.paused[roomId].map(id=>data.employees.find(e=>e.id===id)?.name ?? '原员工').join('、')+' 的待发已暂停' : '已暂停自动续发'}</small><button className="text-button" onClick={()=>outbox.pause(roomId,false).catch(error=>notify(errorText(error)))}>继续发送</button></div>}
      {visibleQueue.length > 0 && <details open className="chat-outbox"><summary>{visibleQueue.length} 条待发消息</summary>
        <ul>{visibleQueue.map((item,index) => {
          const access = outboxDestination(item, data);
          const original = item.roomId === roomId && !closed;
          const editable = original && ['pending','failed'].includes(item.status);
          const names = item.targets.map(id=>data.employees.find(e=>e.id===id)?.name ?? '原员工').join('、');
          const run = currentRuns.find(row=>row.employeeId===item.targets[0] && !['awaiting_confirmation','queued'].includes(row.phase));
          const reason = item.targets.length!==1 ? '多人消息保留待发，按原收件人一起发送' : item.draft.replyTo?.delivery ? '含文件版本，保留待发' :
            !run || external || project?.joinedLinkId || outbox.isPaused(roomId,item.targets) ? names+' 当前不能接收引导' : '';
          const editing = item.id===outbox.editing?.id;
          const status = item.status==='checking' ? '发送结果待核实' : item.status==='sending' ? '正在发送' : access!=='available' ? '原收件人不可用' : item.status==='failed' ? '未送达，已保留' : '';
          const change = patch=>outbox.change(item,patch).catch(()=>notify('待发消息已变化，请重试。'));
          const move = offset => {
            const other = queued[index+offset];
            if (!other || !['pending','failed'].includes(other.status)) return null;
            return <button className="quiet-button" aria-label={offset<0?'上移':'下移'} onClick={()=>change({swap:other.id})}>{offset<0?'↑':'↓'}</button>;
          };
          return <li key={item.id} draggable={editable && !editing}
            onDragStart={event=>{
              draggedItem.current=item;
              event.dataTransfer.effectAllowed='move';
              event.dataTransfer.setData('application/x-crewlink-outbox',item.id);
            }}
            onDragEnd={()=>{draggedItem.current=null;}}
            onDragOver={event=>{if (editable && draggedItem.current) {event.preventDefault();event.dataTransfer.dropEffect='move';}}}
            onDrop={event=>{
              const source=draggedItem.current;
              if (!editable || !source || source.roomId!==roomId || source.id===item.id) return;
              event.preventDefault(); event.stopPropagation(); draggedItem.current=null;
              void outbox.change(source,{swap:item.id}).catch(()=>notify('待发消息已变化，请重试。'));
            }}>
            <span><small>{index+1} · {names} {status} {item.draft.replyTo && '· 引用'} {item.draft.attachments.map(a=>a.name).join('、')}</small>
              {editing ? <textarea autoFocus aria-label="编辑待发消息" value={outbox.editing.text} onChange={event=>outbox.setEditing({id:item.id,text:event.target.value})}/> :
                <strong title={item.draft.text}>{item.draft.text || '含附件的待发消息'}</strong>}
            </span>
            {editable && (editing ? <>
              <button className="quiet-button" onClick={()=>change({text:outbox.editing.text})}>保存</button>
              <button className="quiet-button" onClick={()=>outbox.setEditing(null)}>取消</button>
            </> : <>
              <button className="quiet-button" onClick={()=>outbox.setEditing({id:item.id,text:item.draft.text})}>编辑</button>
              {move(-1)}{move(1)}
              {access==='available' && <button className="quiet-button" title={reason} onClick={async ()=>{
                if (reason) return notify(reason);
                const result=await outbox.steer(item,run.runId);
                if (result && result!=='sent' && currentRoom.current===roomId) notify(result==='checking'?'正在核对引导回执。':result==='removed'?'这条待发消息已移除。':names+' 暂未收到，消息留在待发列表。');
              }}>立即引导</button>}
              {access==='available' && item.status==='failed' && <button className="quiet-button" onClick={()=>outbox.retry(item)}>重试</button>}
              <button className="quiet-button" onClick={()=>restoreQueued(item)}>退回草稿</button>
            </>)}
            {(!original || item.status==='checking') && item.draft.text && <button className="quiet-button" onClick={()=>copyQueued(item)}>复制正文</button>}
            {item.status!=='sending' && <button className="icon-button" title="丢弃待发消息" aria-label="丢弃待发消息" onClick={()=>discardQueued(item)}><Icon name="close" size={14}/></button>}
          </li>;
        })}</ul>
      </details>}
      <LiveActivity key={roomId} group={Boolean(project)} employees={data.employees} cards={cards}
        runs={active && !expanded ? currentRuns.filter(run => run.phase !== 'awaiting_confirmation' || cards.some(item => item.runId === run.runId)) : []}
        onHandle={item => { selectCard(item); setExpandedCard(item.key); }}
        onStop={stopRuns} onChain={controlChain} />
      {emptyGroup && ownsProject(project) && <div className="row"><CustomSelect label="添加员工" value="" placeholder="添加员工" disabled={adding}
        options={data.employees.filter(e=>e.status==='active').map(e=>({value:e.id,label:e.name}))}
        onChange={employeeId=>addColleague({id:employeeId})}/></div>}
      {selecting ? <MessageSelection key={roomId} direct={selectionMode.forwarding} messages={selectedMessages} data={data} roomId={roomId} notify={notify}
        onForward={(targetConversationId, note) => invoke('chat:forward', { sourceConversationId: roomId, ...(note && { note }),
          messageIds: selectedMessages.map(message => message.messageId), targetConversationId })}
        onDiscuss={privateRoom ? openDiscussion : undefined} onCancel={() => setSelectionMode(null)} /> :
      <div className={`composer ${!peer && !hasModel ? 'is-unconfigured' : ''}`} ref={composer} tabIndex={-1}>
        {project && missingModels.length>0 && <small>以下员工尚未配置可用模型，消息未发送：{missingModels.map(person=>person.name).join('、')}</small>}
        {targetChanged && <div className="row wrap"><small>原收件人已变化</small><button className="text-button" onClick={()=>updateDraft({recipients:undefined,target:''})}>改发给{namedRecipients.join('、') || '当前会话'}</button></div>}
        {draft.replyTo && <div className="composer-quote"><Icon name="quote" size={14} /><span title={quoteExcerpt(draft.replyTo.excerpt)}>引用 {draft.replyTo.senderName}：{quoteExcerpt(draft.replyTo.excerpt)}</span><button className="icon-button" aria-label="取消引用" disabled={sending} onClick={() => updateDraft({ replyTo: null })}><Icon name="close" size={14} /></button></div>}
        {!!draft.attachments.length && <div className="staged-attachments">{draft.attachments.map(attachment =>
          <AttachmentCard key={attachment.id} attachment={attachment} roomId={roomId} compact draftImage
            onOpen={attachment.mime === 'text/markdown' && (!joined || joined.allowExternalDownload)
              ? () => invoke('chat:openDraftMarkdown',{roomId,attachmentId:attachment.id}).catch(error=>notify(errorText(error))) : undefined}
            onRemove={sending || staging ? undefined : () => updateDraft({attachments:draft.attachments.filter(item=>item.id!==attachment.id)})}/>)}</div>}
        {mentionOpen && !optimization.running && <MentionMenu anchor={textarea} items={mentionItems} selectedId={mentions[0]} onClose={() => setDismissedMention(true)} onChoose={item => {
          const start = activeMention?.start ?? draft.text.length, end = activeMention?.end ?? draft.text.length;
          const inserted = `@${item.label} `;
          const nextText = `${draft.text.slice(0, start)}${inserted}${draft.text.slice(end)}`;
          const nextCaret = start + inserted.length;
          updateDraft({ target: '', text: nextText,recipients:undefined });
          setCaret(nextCaret);
          if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => {
            const el = textarea.current;
            if (el) { el.focus(); el.setSelectionRange?.(nextCaret, nextCaret); }
          });
          textarea.current?.focus();
        }} />}
        {commandsOpen && <CommandsMenu anchor={composer} commands={visibleCommands} highlighted={visibleCommands.length ? commandIndex % visibleCommands.length : -1}
          choose={chooseCommand} close={closeCommands} search={commandQuery} onSearch={commandsExplicit ? setSearch : undefined} onKeyDown={handleSendKeys}/>}
        {voice.state && <DictationBar {...voice}/>}
        <textarea ref={textarea} readOnly={!!voice.state || optimization.running} aria-label="消息草稿" aria-busy={optimization.running} placeholder={project?.joinedLinkId && !connected ? '暂时无法连接' : viewOnly ? '当前群聊仅可查看，不能发送消息' : !peer && !hasModel ? '配置模型后即可开聊' : closed ? '当前对话不可发送消息' : joined || hostWithPartners ? '写下消息，用 @ 提及群成员…' : project ? '用 @ 选择一位或多位员工，用 / 查找技能和指令…' : privateRoom ? '说说想一起完成的事，用 / 查找技能和指令…' : '写下消息…'} disabled={closed || sending} value={viewOnly ? '' : draftText} onChange={event => { setCaret(typeof event.target.selectionStart === 'number' ? event.target.selectionStart : event.target.value.length); updateDraft({ text: event.target.value }); }} onSelect={event => setCaret(event.currentTarget.selectionStart)} onClick={event => setCaret(event.currentTarget.selectionStart)} onKeyUp={event => setCaret(event.currentTarget.selectionStart)} onPaste={handlePaste} onKeyDown={handleSendKeys} />
        <div className="composer-footer"><div className="composer-tools">
          <button type="button" className="icon-button" ref={toolTrigger} aria-label="更多工具" data-tooltip="更多工具" aria-expanded={toolsOpen}
            aria-haspopup="menu" onClick={()=>setToolRoom(toolsOpen ? null : roomId)}><Icon name="plus" size={18}/></button>
          <ActionMenu label="更多工具" anchor={toolTrigger} open={toolsOpen} onOpenChange={open=>setToolRoom(open ? roomId : null)}>
            {savePreferences && <button type="button" role="menuitem" aria-label="命令面板" aria-expanded={commandsOpen}
              disabled={closed || sending || optimization.running || !!voice.state}
              onClick={() => commandsOpen ? closeCommands() : setCommandsExplicit(true)}><Icon name="slash" size={16}/>命令面板</button>}
            {privateRoom && isDesktop && !optimization.running && <button type="button" role="menuitem" disabled={!canOptimize || !commandDraft.trim() || sending || staging || !!voice.state}
              onClick={() => { if (activeToken) updateDraft({text:commandDraft}); optimize(commandDraft); }}><Icon name="optimize" size={16}/>润色提问</button>}
            {privateRoom && isDesktop && <button type="button" role="menuitem" disabled={sending || staging} onClick={()=>setSidePanel({type:'image',roomId})}><Icon name="image" size={16}/>图片创作</button>}
            {!closed && !peer && <button type="button" role="menuitem" onClick={openMeeting}><Icon name="mic" size={16}/>会议录音与纪要</button>}
            {!closed && !peer && !project?.joinedLinkId && <button type="button" role="menuitem" onClick={schedule}><Icon name="clock" size={16}/>定时任务</button>}
            {project && !viewOnly && roster.length > 0 && <div onClick={event=>event.stopPropagation()} onKeyDown={event=>event.stopPropagation()}><CustomSelect label={memberPicker ? '提及成员' : '回复员工'}
            value={mentions[0] ?? (mentionsAll(draft.text) ? ALL_MENTION_ID : '')} disabled={closed || sending || optimization.running}
            options={[{value:'',label:'群聊'},
              ...(canMentionAll ? [{ value: ALL_MENTION_ID, label: '@所有人' }] : []),
              ...roster.map(e => ({ value:e.id, label:'@' + e.name + (memberPicker ? ' · ' + e.badge +
                (e.badge === '外部员工' && e.partnerName ? ' · ' + e.partnerName : '') : '') }))]}
            onChange={target => {
              setToolRoom(null);
              if (!target) return;
              const name = target === ALL_MENTION_ID ? '所有人' : roster.find(e => e.id === target)?.name;
              if (!name || mentions.includes(target) || (target === ALL_MENTION_ID && mentionsAll(draft.text))) return;
              const text = [draft.text.trimEnd(), '@' + name + ' '].filter(Boolean).join(' ');
              updateDraft({text,target:'',recipients:undefined});
              setCaret(text.length);
              if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => textarea.current?.focus());
            }} /></div>}
          </ActionMenu>
          <button type="button" className="icon-button" aria-label="添加附件" data-tooltip="添加附件" disabled={closed || staging || sending || draft.attachments.length >= CHAT_LIMITS.attachments} onClick={() => stage()}><Icon name="paperclip" size={18} /></button>
          <input hidden type="file" multiple ref={imagePicker} accept="image/png,image/jpeg,image/webp,image/gif" onChange={event=>{
            const files = Array.from(event.target.files);
            event.target.value = '';
            if (files.length) void stage(files);
          }}/>
          <button type="button" className="icon-button" aria-label="添加图片" data-tooltip="添加图片" disabled={closed || staging || sending || draft.attachments.length >= CHAT_LIMITS.attachments} onClick={()=>imagePicker.current?.click()}><Icon name="image" size={18}/></button>
          {optimization.running && <button type="button" className="icon-button" aria-label="停止优化" data-tooltip="停止优化" onClick={optimization.cancel}><Icon name="stop" size={16}/></button>}
          {draft.optimizedFrom && !optimization.running && <button type="button" className="text-button" disabled={sending || !!voice.state}
            onClick={() => { updateDraft({text:draft.optimizedFrom}); setCaret(draft.optimizedFrom.length); textarea.current?.focus(); }}>还原原文</button>}
          {namedRecipients.length>1 ? <small className="composer-recipients" title={'根据消息中的 @ 发送给 ' + namedRecipients.join('、')} role="status">
            {namedRecipients.map(name=>'@'+name).join(' ')}
          </small> : null}{staging && <small role="status">正在添加附件…</small>}</div>
          <div className="composer-actions">
            {viewOnly ? null : !peer && !hasModel ? <button className={steward ? "quiet-button" : "primary-button"} onClick={configureModel} title="此员工尚无可用模型">{missingModel?.name}配置模型</button> : <>
              {!voice.state && !optimization.running && steering && (draft.text.trim() || steerImages) && <button type="button" className="secondary-button" disabled={sending || staging} onClick={steer} title="让当前员工在下一步读到这段补充">本轮插话</button>}
              <VoiceButton voice={voice} disabled={closed || sending || staging || optimization.running}/>
              <button className="primary-button" disabled={Boolean(voice.state || optimization.running || closed || sending || staging || (!draft.text.trim() && !draft.attachments.length))} onClick={() => send()}>{sending ? '发送中…' : shouldQueue ? '加入队列' : '发送'}</button>
            </>}
          </div>
        </div>
      </div>}
    </div>
    {manageCommands && savePreferences && <ManageCommands commands={preferences?.quickCommands ?? []} onChange={quickCommands => savePreferences({ quickCommands })} close={() => setManageCommands(false)} />}
    {dragging && <div className="chat-drop-overlay"><Icon name="paperclip" size={30} /><strong>松开即可添加到输入框</strong><small>每条消息最多 {CHAT_LIMITS.attachments} 个附件，单个不超过 50 MB</small></div>}
  </section>
    {meetingSession && <MeetingPanel key={meetingSession.roomId} roomId={meetingSession.roomId}
      expanded={drawerVisible && sidePanel.type === 'meeting' && inMeetingRoom}
      projects={inMeetingRoom && privateRoom ? data.projects : []} employees={data.employees}
      recipients={inMeetingRoom && privateRoom ? project ? available : employee ? [employee] : [] : []}
      onClose={dismissDrawer} onExpand={openMeeting} onCapture={setCapturing}/>}
    {sidePanel?.roomId===roomId && active && (sidePanel.type==='image' ?
      privateRoom && isDesktop && <ImageStudio key={roomId} roomId={roomId} canAttach={draft.attachments.length<CHAT_LIMITS.attachments && !sending && !staging} accounts={data.providerAccounts} onClose={()=>setSidePanel(null)}
        onAttach={attachment=>{
          if (draft.attachments.length >= CHAT_LIMITS.attachments) throw new Error('attachment/too-many');
          updateDraft({ attachments: appendAttachments(draft.attachments, [attachment]) });
        }}/> :
      sidePanel.type === 'discussion' && privateRoom && <DiscussionPanel key={roomId + ':' + (sidePanel.retry ?? 'new') + ':' + (sidePanel.employeeId ?? '') + ':' + sidePanel.sources.map(row=>row.messageId).join(',')} hidden={deliveryBlocked} roomId={roomId} sources={sidePanel.sources} retryMode={sidePanel.retry} recipient={sidePanel.employeeId ? {id:sidePanel.employeeId} : recipient} employees={project ? available : [employee]} data={data} messages={messages} onDraft={restoreToComposer} onClose={dismissDrawer}/>)}
  </>;
}
