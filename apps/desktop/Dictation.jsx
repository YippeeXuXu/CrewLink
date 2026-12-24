import { useEffect, useRef, useState } from 'react';
import { invoke } from './api.js';
import { Icon } from './ui.jsx';

export function appendSpeech(draft, text) {
  return draft + (draft && text && !/\s$/.test(draft) ? '\n' : '') + text;
}

export function useDictation(roomId, active, commit, notify) {
  const [state, setState] = useState(null);
  const session = useRef(null);
  function detach(current) {
    if (current !== session.current) return;
    session.current = null;
    clearTimeout(current.timer);
    setState(null);
  }
  function cancel() {
    const current = session.current;
    if (!current) return;
    current.cancelled = true;
    detach(current);
    void invoke('dictation:cancel', current.key).catch(() => {});
  }
  function remember(current, result) {
    const final = result.transcript ?? '';
    const partial = result.partial?.local ?? '';
    // A disappearing preview is not a new, shorter final transcription.
    if (partial || (final && final !== current.final)) {
      current.final = final;
      current.text = final + partial;
    }
  }
  async function finish(current, { ended = false, manual = false } = {}) {
    if (current.stopping) return;
    current.stopping = true;
    clearTimeout(current.timer);
    if (session.current === current) setState(old => ({...old, stopping:true}));
    if (!ended) {
      try {
        remember(current, await invoke('dictation:stop', current.key));
        if (manual && current === session.current && !current.text) notify('没有识别到语音，请重试。');
      } catch {
        if (current === session.current) notify(current.text ? '听写中断，已保留识别到的内容。' : '听写中断，请重试。');
      }
    }
    if (current.cancelled) return;
    const visible = current === session.current;
    detach(current);
    if (current.text) commit(current.roomId, current.text, visible);
  }
  useEffect(() => () => {
    const current = session.current;
    if (!current) return;
    detach(current);
    void finish(current);
  }, [roomId, active]);
  async function request(current, action) {
    try {
      const result = await invoke('dictation:' + action, current.key);
      if (current !== session.current || current.stopping) return;
      remember(current, result);
      const status = result.status?.local;
      const denied = ['denied','speech-denied','unavailable'].includes(status);
      if (!result.running || denied || result.failed || result.cancelled) {
        void finish(current, {ended:!result.running});
        if (result.cancelled) return;
        if (result.reason) return notify(result.reason);
        if (denied && result.web) return notify('请检查麦克风设备，并在系统隐私设置中允许桌面应用访问麦克风。');
        if (denied || result.failed || !result.available) notify(denied
          ? '请在系统设置中允许麦克风和语音识别，并检查本机语音包。'
          : '语音输入不可用，请检查麦克风或稍后重试。');
        else if (!current.text) notify('没有识别到语音，请重试。');
        return;
      }
      if (status === 'listening') current.started ??= Date.now();
      const seconds = current.started ? Math.floor((Date.now() - current.started) / 1000) : 0;
      const text = current.text;
      const level = Math.round((result.level ?? 0) * 20) / 20;
      setState(old => old?.seconds === seconds && old.text === text && old.level === level &&
        old.listening === !!current.started ? old : { roomId, seconds, text, level, listening:!!current.started });
      current.timer = setTimeout(() => request(current, 'poll'), 200);
    } catch {
      if (session.current !== current || current.stopping) return;
      void finish(current);
      notify('无法启动或继续听写，请检查录音权限，或结束其他录音后重试。');
    }
  }
  function toggle() {
    const current = session.current;
    if (current) return void finish(current, {manual:true});
    const next = { key:{id:crypto.randomUUID()}, roomId, text:'' };
    session.current = next;
    setState({roomId, text:'', seconds:0});
    void request(next, 'start');
  }
  return { state:active && state?.roomId === roomId ? state : null, toggle, cancel };
}

export function DictationBar({ state, toggle, cancel }) {
  const { seconds, level, listening, stopping } = state;
  const time = [Math.floor(seconds/60),seconds%60].map(n=>String(n).padStart(2,'0')).join(':');
  return <div className="dictation-bar">
    <i aria-hidden="true"/><span>{stopping ? '整理中…' : listening ? time : '正在准备…'}</span>
    <meter aria-label="麦克风音量" value={level ?? 0} />
    <button type="button" className="text-button" disabled={stopping} onClick={toggle}>完成</button>
    <button type="button" className="quiet-button" onClick={cancel}>取消</button>
  </div>;
}

export function VoiceButton({ voice, disabled }) {
  return <button type="button" className="icon-button" aria-label="语音输入" data-tooltip="语音输入"
    aria-pressed={!!voice.state} disabled={disabled || voice.state?.stopping} onClick={voice.toggle}><Icon name="waveform" size={18}/></button>;
}
