import { useEffect, useRef, useState } from 'react';
import { invoke, isDesktop, subscribe } from './api.js';
import { CustomSelect } from './components/Select.jsx';
import { fileSize } from './presentation.js';
import { StatusPill } from './components/StatusPill.jsx';
import { SettingsMetrics } from './components/SettingsMetrics.jsx';
import { InfoTip } from './components/InfoTip.jsx';
import { errorText } from './ui.jsx';

const defaultFormat = `一、会议摘要
用 2–4 句话概括核心议题和关键结论。

二、重点内容
按议题归纳 3–8 条重点，列出结论、关键数据、分工与时间。`;

function TranscriptionSettings() {
  const [saved, setSaved] = useState(null), [edits, setEdits] = useState({});
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const keyInput = useRef(null);
  useEffect(() => {
    if (!isDesktop) return;
    let active = true;
    const reload = () => invoke('meeting:transcription').then(value => {
      if (active) { setSaved(value); setError(''); }
    }).catch(e => { if (active) setError(errorText(e)); });
    void reload();
    const off = subscribe(event => {
      if (event.type === 'tool_end' && event.toolName === 'crewlink_update_meeting_transcription' && event.outcome === 'succeeded') {
        if (keyInput.current) keyInput.current.value = '';
        setEdits({}); setNotice('已重新读取转写设置');
        void reload();
      }
    });
    return () => { active = false; off(); };
  }, []);
  if (!isDesktop) return null;
  const draft = { ...saved, ...edits };
  const cloud = draft.engine === 'cloud';
  const edit = (field, value) => {
    setNotice(''); setError('');
    setEdits(old => ({ ...old, [field]:value }));
  };
  async function save(clear = false) {
    const apiKey = keyInput.current?.value;
    const patch = clear ? { baseUrl:saved.baseUrl, apiKey:'' } : cloud
      ? { ...edits, ...(apiKey && { baseUrl:draft.baseUrl, apiKey }) } : { engine:'local' };
    if (!Object.keys(patch).length || busy) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await invoke('meeting:saveTranscription', patch);
      setSaved(result);
      if (!clear) setEdits({});
      if (keyInput.current) keyInput.current.value = '';
      setNotice(clear ? '已清空密钥' : '已保存');
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  const field = (name, label, placeholder) => <div className="setting-row">
    <label htmlFor={'asr-' + name}>{label}</label>
    <input id={'asr-' + name} value={draft[name]} title={draft[name]} disabled={busy} placeholder={placeholder} spellCheck={false}
      onChange={e => edit(name, e.target.value)} />
  </div>;
  return <section className="settings-group" data-setting-id="transcription">
    <h4>会议转写</h4>
    {saved && <div className="inset-card inset-rows">
      <div className="setting-row"><span><label htmlFor="asr-engine">语音转文字方式</label> <InfoTip label="云端转写隐私说明" text="音频分段将发送至所选云端语音服务。未转写的分段暂存本机，重试成功或删除会议后清除。" /></span>
        <CustomSelect id="asr-engine" aria-label="语音转文字方式" disabled={busy} value={draft.engine} onChange={value => edit('engine',value)}
          options={[{value:'local',label:'本机离线'},{value:'cloud',label:'云端高清'}]} />
      </div>
      {cloud && <>
        {field('baseUrl','接口地址','兼容 OpenAI 的基础地址或完整转写地址')}
        {field('model','模型名','如 whisper-large-v3-turbo')}
        {field('language','语言','自动识别，或输入 zh、en 等语言代码')}
        <div className="setting-row">
          <label htmlFor="asr-key">API Key</label>
          <input id="asr-key" ref={keyInput} disabled={busy} type="password" autoComplete="new-password"
            onChange={() => setNotice('')} placeholder={saved.hasApiKey && saved.baseUrl === draft.baseUrl ? '••••••••　已配置，留空不修改' : '填写此地址的密钥'} />
        </div>
      </>}
      {(cloud || draft.engine !== saved.engine || notice) && <div className="row wrap asr-actions">
        <button type="button" className="primary-button" disabled={busy} onClick={() => save()}>保存转写设置</button>
        {cloud && saved.hasApiKey && saved.baseUrl === draft.baseUrl &&
          <button type="button" className="danger-outline-button" disabled={busy} onClick={() => save(true)}>清空密钥</button>}
        <small role="status">{notice}</small>
      </div>}
    </div>}
    {error && <small className="error" role="alert">{error}</small>}
  </section>;
}

function SpeechSettings() {
  const [state, setState] = useState(null), [error, setError] = useState('');
  useEffect(() => {
    if (!isDesktop) return;
    let active = true, timer;
    async function refresh() {
      try {
        const next = await invoke('meeting:asrStatus');
        if (!active) return;
        setState(next);
        if (next.downloading) timer = setTimeout(refresh, 800);
      } catch (e) { if (active) setError(errorText(e)); }
    }
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [state?.downloading]);
  async function change(channel, input) {
    setError('');
    try { setState(await invoke(channel, input)); }
    catch (e) { setError(errorText(e)); }
  }
  if (!isDesktop) return null;
  const engine = { sensevoice: '本机离线', system: '系统识别', unavailable: '仅导入字幕' };
  return <section className="settings-group" data-setting-id="speech">
    <h4>语音识别 <InfoTip label="离线语音模型说明" text="聊天语音输入和本机转写需要启用离线语音模型。" /></h4>
    <div className="inset-card inset-rows">
      {state && <SettingsMetrics items={[
        ['识别方式', engine[state.engine]],
        ['离线语音模型', <StatusPill tone={state.ready ? 'success' : 'muted'}>
          {state.ready ? state.bundled ? '内置就绪' : '已就绪' : state.downloading ? '下载中' : state.addon ? '待下载' : '不可用'}
        </StatusPill>],
        ['模型大小', fileSize(state.total) || '—'],
        ...(state.web ? [['麦克风',state.microphone],['系统声音',state.systemAudio]] : []),
      ]} />}
      {state?.web && !state.addon && <small className="error">缺少离线语音组件，请重新安装适用于本机的 CrewLink。</small>}
      {state?.ready && <label className="setting-row"><span>本机识别与声纹分离</span>
        <input type="checkbox" role="switch" checked={state.enabled} onChange={e => change('meeting:configureAsr', { enabled: e.target.checked })} />
      </label>}
      {state?.addon && !state.ready && <button type="button" className="secondary-button" disabled={state.downloading} onClick={() => change('meeting:downloadAsr')}>
        {state.downloading ? '下载并校验中 · ' + Math.floor(state.bytes * 100 / state.total) + '%' : state.failed ? '重试并续传' : '下载并启用本机识别'}
      </button>}
      {(error || state?.failed) && <small className="error" role="alert">{error || '高精度识别暂不可用，请重试。'}</small>}
    </div>
  </section>;
}

export default function MeetingSettings({ pageActions = actions => actions, preferences, savePreferences }) {
  const saved = preferences.meetingMinutesFormat || defaultFormat;
  const [draft, setDraft] = useState(saved), [busy, setBusy] = useState(false), [status, setStatus] = useState('');
  async function save(value) {
    setBusy(true); setStatus('');
    try {
      const format = value === defaultFormat ? '' : value;
      await savePreferences({ meetingMinutesFormat: format });
      setDraft(format || defaultFormat);
      setStatus(format ? '已保存' : '已恢复默认');
    } catch (e) { setStatus(errorText(e)); }
    finally { setBusy(false); }
  }
  return <div className="general-settings compact-settings">
    <TranscriptionSettings />
    <section className="settings-group" data-setting-id="minutes">
      <h4><label htmlFor="minutes-format">会议纪要格式</label> <StatusPill tag tone="accent">{preferences.meetingMinutesFormat ? '自定义' : '默认'}</StatusPill></h4>
      <div className="model-rule-editor inset-card inset-body">
        <textarea id="minutes-format" rows={6} maxLength={4000} value={draft} disabled={busy} onChange={e => { setDraft(e.target.value); setStatus(''); }} />
        <div className="row wrap">
          {pageActions(<button type="button" className="primary-button" disabled={busy || !draft.trim() || draft.trim() === saved} onClick={() => save(draft.trim())} aria-label="保存会议纪要格式">保存纪要格式</button>)}
          <button type="button" className="secondary-button" disabled={busy || (!preferences.meetingMinutesFormat && draft === defaultFormat)} onClick={() => save('')}>恢复默认</button>
          <small role="status">{status}</small>
        </div>
      </div>
    </section>
    <SpeechSettings />
  </div>;
}
