import StewardSetup from './StewardSetup.jsx';
import { StatusPill } from './components/StatusPill.jsx';
import { providerModels, filterProviderModels } from './settings-wave2.js';
import { reasoningOptionsForModel, normalizeReasoningEffort } from '../../packages/shared/model-reasoning.js';
import { useEffect, useId, useRef, useState } from 'react';
import { invoke } from './api.js';
import { Icon, Field, errorText } from './ui.jsx';
import { CustomSelect, GroupedModelSelect } from './components/Select.jsx';
import { isLoopbackUrl, providerHasCredentials, sameProviderEndpoint } from '../../packages/shared/provider-auth.js';

function localMagpie(account) {
  return account?.enabled && isLoopbackUrl(account.baseUrl) && (account.vendor === 'magpie' || new URL(account.baseUrl).port === '3425')
    && providerModels(account).length > 0;
}
function refreshLevels(account) {
  return invoke('provider:discoverAccount', { accountId: account.id, metadataOnly: true });
}

export function AccountCard({ account, refresh, onEdit }) {
  const [busy, setBusy] = useState(false), [status, setStatus] = useState('');
  const pending = useRef(false);
  async function toggleEnabled() {
    if (pending.current) return;
    pending.current = true; setBusy(true); setStatus('');
    try { await invoke('provider:saveAccount', { id: account.id, enabled: !account.enabled }); await refresh(); }
    catch (error) { setStatus(errorText(error)); }
    finally { pending.current = false; setBusy(false); }
  }
  return <article className="provider-account">
    <div className="account-summary setting-row">
      <div className="provider-identity"><h4 title={account.label}>{account.label}</h4></div>
      <StatusPill tone={!account.enabled ? 'muted' : providerHasCredentials(account) ? 'success' : 'warning'}>{!account.enabled ? '已停用' : providerHasCredentials(account) ? '已配置' : '待配置'}</StatusPill>
      <input type="checkbox" role="switch" aria-label={`启用${account.label}`} checked={account.enabled} disabled={busy} onChange={toggleEnabled} />
      <button type="button" className="secondary-button" aria-label={`编辑${account.label}`} aria-haspopup="dialog" disabled={busy} onClick={onEdit}>编辑</button>
    </div>
    {status && <p className="status-message error" role="alert">{status}</p>}
  </article>;
}

export function ProviderDialog({ account, presets, refresh, onClose, focusKey = false }) {
  const preset = presets.find(p => p.id === 'deepseek') ?? presets[0];
  const [config, setConfig] = useState(account ? { ...account, manualModels: account.manualModels ?? [], apiKind: account.apiKind ?? (account.vendor === 'anthropic' ? 'anthropic' : 'openai-compatible') } : { label: preset?.name ?? '', apiKind: preset?.apiKind ?? 'openai-compatible', baseUrl: preset?.baseUrl ?? '', enabled: true, manualModels: [] });
  const [key, setKey] = useState(''), [manual, setManual] = useState(''), [status, setStatus] = useState(''), [error, setError] = useState('');
  const [removedModels, setRemovedModels] = useState([]);
  const [modelSearch, setModelSearch] = useState(''), [selectedOnly, setSelectedOnly] = useState(false);
  const [busy, setBusy] = useState(false), [confirmDelete, setConfirmDelete] = useState(false);
  const [showKey, setShowKey] = useState(false), [testing, setTesting] = useState(false), [discovering, setDiscovering] = useState(false), [connection, setConnection] = useState(null);
  const keyId = useId(), titleId = useId(), connectionId = useId();
  const pending = useRef(false), dialogRef = useRef(null), pickerRef = useRef(null);
  useEffect(() => {
    const dialog = dialogRef.current, previous = document.activeElement;
    dialog.showModal();
    dialog.querySelector(focusKey ? '.provider-key-input input' : 'input')?.focus({ preventScroll: !focusKey });
    return () => { dialog.close(); if (previous?.isConnected) previous.focus({ preventScroll: true }); };
  }, []);
  const close = () => { if (!pending.current) onClose?.(); };
  const change = patch => {
    const endpointChanged = (patch.baseUrl !== undefined && patch.baseUrl !== config.baseUrl)
      || (patch.apiKind !== undefined && patch.apiKind !== config.apiKind) || patch.vendor !== undefined;
    const credentialsChanged = endpointChanged && !sameProviderEndpoint(config, { ...config, ...patch });
    setConfig(old => ({ ...old, ...patch, ...(endpointChanged ? { discoveredModels: [], manualModels: [] } : {}), ...(credentialsChanged ? { hasApiKey: false } : {}) }));
    if (credentialsChanged) { setKey(''); setShowKey(false); }
    if (endpointChanged) { setRemovedModels([]); setModelSearch(''); setSelectedOnly(false); setManual(''); }
    setConnection(null); setError(''); setStatus(''); setConfirmDelete(false);
  };
  async function testConnection() {
    if (pending.current) return;
    pending.current = true; setBusy(true); setTesting(true); setConnection(null);
    try {
      const result = await invoke('provider:testConnection', {
        ...(config.id ? { accountId: config.id } : {}), baseUrl: config.baseUrl, apiKind: config.apiKind, apiKey: key,
        modelId: manual.trim() || config.manualModels[0] || config.discoveredModels?.[0] || '',
      });
      setConnection(result);
      if (result.ok && !key.trim() && localMagpie(account) && sameProviderEndpoint(account, config)) {
        await refreshLevels(account);
        await refresh();
      }
    } catch (error) { setConnection({ ok: false, message: errorText(error) }); }
    finally { pending.current = false; setBusy(false); setTesting(false); }
  }
  async function save(discover = false) {
    if (pending.current) return;
    pending.current = true; setBusy(true); setDiscovering(discover); setError(''); setStatus('');
    try {
      const { id, vendor, apiKind, label, baseUrl, enabled, manualModels } = config;
      let saved = await invoke('provider:saveAccount', { ...(id ? { id } : {}), ...(vendor ? { vendor } : {}), label, baseUrl, enabled, manualModels: manualModels.filter(model => !removedModels.includes(model)), apiKind, ...(removedModels.length ? { removedModels } : {}), ...(key.trim() ? { apiKey: key.trim() } : {}) });
      // Saving a new key may discover more models. Keep the explicit picker selection.
      if (!discover) {
        const selected = new Set(providerModels(config).filter(model => !removedModels.includes(model)));
        const unselected = providerModels(saved).filter(model => !selected.has(model));
        if (unselected.length) saved = await invoke('provider:saveAccount', { id: saved.id, removedModels: unselected });
      }
      setKey(''); setShowKey(false); setConnection(null); setConfig(saved); if (!discover) setRemovedModels([]);
      let result = saved;
      if (discover && !key.trim()) result = await invoke('provider:discoverAccount', { accountId: saved.id });
      if (!discover && !key.trim() && localMagpie(saved)) await refreshLevels(saved);
      if (result.account) setConfig(result.account);
      if (discover && result.discovery === 'available') {
        setRemovedModels([]);
        revealModels();
      }
      setStatus(result.discovery ? (result.discovery === 'available' ? `已获取 ${result.models?.length ?? result.discoveredModels?.length ?? 0} 个模型` : result.reason || '暂时无法获取模型，可手动补充。') : '配置已保存。');
      await refresh();
      if (!discover) onClose?.();
    } catch (error) { setError(errorText(error)); }
    finally { pending.current = false; setBusy(false); setDiscovering(false); }
  }
  async function remove() {
    if (pending.current) return;
    if (!confirmDelete) { setConfirmDelete(true); setError(''); setStatus(`删除「${config.label}」及其密钥？`); return; }
    pending.current = true; setBusy(true);
    try { await invoke('provider:removeAccount', { accountId: config.id }); await refresh(); onClose?.(); }
    catch (error) { setError(errorText(error)); }
    finally { pending.current = false; setBusy(false); }
  }
  function revealModels() {
    setModelSearch('');
    if (pickerRef.current) pickerRef.current.open = true;
  }
  function addModel() {
    if (!manual.trim() || pending.current) return;
    change({ manualModels: [...new Set([...config.manualModels, manual.trim()])] }); setRemovedModels(old => old.filter(model => model !== manual.trim())); setManual('');
    revealModels();
  }
  const title = config.id ? '编辑模型供应' : '添加模型供应';
  const models = providerModels(config, removedModels);
  const visibleModels = filterProviderModels(models, modelSearch, selectedOnly, removedModels);
  function selectModel(model, selected) {
    setRemovedModels(old => selected ? old.filter(value => value !== model) : [...new Set([...old, model])]);
    if (selected && !(config.discoveredModels ?? []).includes(model) && !config.manualModels.includes(model)) change({ manualModels: [...config.manualModels, model] });
  }
  return <dialog ref={dialogRef} className="provider-modal" aria-labelledby={titleId} onCancel={event => { event.preventDefault(); event.stopPropagation(); close(); }} onClick={event => {
    if (event.target !== event.currentTarget) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) { event.stopPropagation(); close(); }
  }}>
    <header className="provider-modal-head"><h2 id={titleId}>{title}</h2><button type="button" className="icon-button" aria-label={`关闭${title}`} disabled={busy} onClick={close}><Icon name="close" size={18} /></button></header>
    <form className="provider-form" onSubmit={event => { event.preventDefault(); return save(); }}>
      <div className="provider-modal-body">
        <div className="provider-config inset-card inset-rows">
        <div className="provider-basics"><Field label="配置名称" required maxLength={120} disabled={busy} value={config.label} onChange={event => change({ label: event.target.value })} /><Field label="接入方式"><CustomSelect disabled={busy} value={config.apiKind} options={[{ value: 'openai-compatible', label: 'OpenAI 兼容' }, { value: 'anthropic', label: 'Anthropic' }]} onChange={apiKind => change({ apiKind })} /></Field></div>
        <div className="provider-address"><Field label="服务地址" required type="url" disabled={busy} placeholder="https://api.example.com/v1/chat/completions" value={config.baseUrl} onChange={event => change({ baseUrl: event.target.value })} />
          <div className="provider-presets" aria-label="地址快捷预设">{['deepseek', 'openai', 'anthropic', 'openrouter', 'siliconflow', 'magpie'].map(id => presets.find(p => p.id === id)).filter(Boolean).map(p => <button key={p.id} type="button" disabled={busy} onClick={() => change({ vendor: p.id, label: p.name, apiKind: p.apiKind ?? (p.id === 'anthropic' ? 'anthropic' : 'openai-compatible'), baseUrl: p.baseUrl })}>{p.name}</button>)}</div>
        </div>
        <div className="field provider-key-field"><label htmlFor={keyId}>访问密钥（API Key）</label>
          <div className="provider-key-controls"><div className="provider-key-input"><input id={keyId} aria-describedby={connectionId} type={showKey ? 'text' : 'password'} value={key} disabled={busy} autoComplete="new-password" spellCheck={false} maxLength={16384} placeholder={config.hasApiKey ? '已配置，留空不修改' : isLoopbackUrl(config.baseUrl) ? '本机接口可留空' : '输入 API Key'} onChange={event => { setKey(event.target.value); setConnection(null); }} />
            <button type="button" className="icon-button" aria-label={showKey ? '隐藏 API Key' : '显示 API Key'} aria-pressed={showKey} disabled={busy} onClick={() => setShowKey(value => !value)}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" /><circle cx="12" cy="12" r="3" />{showKey && <path d="m3 3 18 18" />}</svg></button>
          </div><span id={connectionId} role="status" aria-live="polite" className={`provider-connection ${connection ? (connection.ok ? 'success' : 'error') : ''}`} title={connection?.message}>{connection ? (connection.ok ? '✓' : '✕') : ''}<span className="sr-only">{connection?.message}</span></span><button type="button" className="secondary-button" disabled={busy} onClick={testConnection}>{testing ? '正在测试…' : '测试连接'}</button></div>
        </div>
        </div>
        <div className="field provider-models inset-card inset-body"><label htmlFor={`${keyId}-model`}>模型名称与清单</label>
          <div className="provider-model-controls"><input id={`${keyId}-model`} aria-label="手动补充模型 ID" placeholder="模型 ID" maxLength={256} disabled={busy} value={manual} onChange={event => { setManual(event.target.value); setConnection(null); }} onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); addModel(); } }} /><button className="secondary-button" type="button" disabled={!manual.trim() || busy} onClick={addModel}>添加</button><button className="secondary-button" type="button" disabled={busy} onClick={() => { if (dialogRef.current.querySelector('form').reportValidity()) return save(true); }}>{discovering ? '正在获取…' : '获取可用模型'}</button></div>
          <details ref={pickerRef} className="settings-disclosure provider-model-picker">
            <summary><strong>可用模型 · 已选 {models.filter(model => !removedModels.includes(model)).length} / {models.length}</strong></summary>
            <div className="provider-model-search"><Icon name="search" size={15} /><input type="search" aria-label="搜索模型" placeholder="搜索模型名称" disabled={busy} value={modelSearch} onChange={event => setModelSearch(event.target.value)} /><div className="provider-model-actions-inline"><button type="button" className="text-button" disabled={busy} onClick={() => { change({ manualModels: [...new Set([...config.manualModels, ...removedModels.filter(model => !(config.discoveredModels ?? []).includes(model))])] }); setRemovedModels([]); }}>全选</button><button type="button" className="text-button" disabled={busy} onClick={() => setRemovedModels(models)}>清空</button><button type="button" className="text-button" disabled={busy} aria-pressed={selectedOnly} onClick={() => setSelectedOnly(!selectedOnly)}>仅看已选</button></div></div>
            <div className="provider-model-list" aria-label="可用模型">{visibleModels.map(model => <label className="provider-model-option" key={model}><input type="checkbox" disabled={busy} checked={!removedModels.includes(model)} onChange={event => selectModel(model, event.target.checked)} /><span title={model}>{model}</span></label>)}{!visibleModels.length && <p className="model-picker-empty">{models.length ? '没有匹配的模型' : '获取可用模型，或手动添加模型 ID'}</p>}</div>
          </details>
        </div>
        {!config.id && <label className="switch-row provider-enabled inset-card inset-body"><span>启用供应商</span><input type="checkbox" role="switch" disabled={busy} checked={config.enabled} onChange={event => change({ enabled: event.target.checked })} /></label>}
        <div className="provider-form-status" aria-live="polite">{error ? <p className="error" role="alert">{error}</p> : <p role="status">{status}</p>}</div>
      </div>
      <footer className="provider-modal-foot">
        <div className="provider-footer-start">{config.id && <button type="button" className="danger-text" disabled={busy} onClick={remove}>{confirmDelete ? '确认删除' : '删除'}</button>}{confirmDelete && <button type="button" className="quiet-button" disabled={busy} onClick={() => { setConfirmDelete(false); setStatus(''); }}>保留</button>}</div>
        <button type="button" className="secondary-button" disabled={busy} onClick={close}>取消</button><button type="submit" className="primary-button" disabled={busy}>保存</button>
      </footer>
    </form>
  </dialog>;
}

export function PlatformDetails({accounts}) {
  const enabled = accounts.filter(a => a.enabled);
  return <section className="settings-group" data-setting-id="platform-details">
    <h4>平台详情</h4>
    <div className="settings-card">
      <details className="settings-disclosure">
        <summary>已启用 {enabled.length} / {accounts.length} 个平台 · 共 {enabled.reduce((sum,a)=>sum + providerModels(a).length, 0)} 个已启用模型</summary>
        {accounts.map(a => <div className="setting-row" key={a.id}><span>{a.label}</span>
          <span>{(a.apiKind ?? a.vendor) === 'anthropic' ? 'Anthropic' : 'OpenAI 兼容'} · {providerModels(a).length} 个模型</span></div>)}
      </details>
    </div>
  </section>;
}

function modelConfig({ providerAccountId, modelId, reasoningEffort }, account) {
  return { providerAccountId, modelId, reasoningEffort: normalizeReasoningEffort(reasoningEffort, modelId, account) };
}

function DefaultModel({ data, refresh, editing }) {
  const initial = data.defaultModelConfig;
  const accountFor = id => data.providerAccounts.find(account => account.id === id);
  const [config, setConfig] = useState(initial);
  const [busy, setBusy] = useState(false), [status, setStatus] = useState('');
  const pending = useRef(false);
  const request = useRef(0), timer = useRef();
  useEffect(() => {
    setStatus('');
    return () => { request.current++; clearTimeout(timer.current); };
  }, [editing]);
  const account = accountFor(config.providerAccountId);
  const { supported, options } = reasoningOptionsForModel(config.modelId, account);
  const effort = normalizeReasoningEffort(config.reasoningEffort, config.modelId, account);
  useEffect(() => { setConfig(initial); }, [initial.providerAccountId, initial.modelId, initial.reasoningEffort]);
  async function save(patch) {
    if (pending.current) return;
    const next = modelConfig({ ...config, reasoningEffort: effort, ...patch }, accountFor(patch.providerAccountId ?? config.providerAccountId));
    pending.current = true; setBusy(true); setStatus('');
    const token = ++request.current;
    clearTimeout(timer.current);
    try {
      await invoke('defaultModel:save', next);
      setConfig(next);
      await refresh();
      if (token !== request.current) return;
      setStatus('已自动保存');
      timer.current = setTimeout(() => { if (token === request.current) setStatus(''); },1500);
    } catch (error) { if (token === request.current) setStatus(errorText(error)); }
    finally { pending.current = false; setBusy(false); }
  }
  return <section className="settings-group"><h4>全局默认模型</h4>
    <fieldset disabled={busy} className="settings-card">
      <Field row label="默认模型"><GroupedModelSelect accounts={data.providerAccounts} value={config} onChange={save} /></Field>
      {account && supported && <Field row label="默认回答深度" settingId="depth"><CustomSelect value={effort} options={options} onChange={reasoningEffort => save({ reasoningEffort })} /></Field>}
    </fieldset>
    <p className="status-message" role="status">{busy ? '正在保存…' : status}</p>
  </section>;
}
export default function ModelSettings({ data, refresh, onReady }) {
  const [editing, setEditing] = useState(null);
  useEffect(() => {
    const accounts = data.providerAccounts.filter(localMagpie);
    if (accounts.length) Promise.allSettled(accounts.map(refreshLevels)).then(refresh);
  }, []);
  return <div className="general-settings">
    {data.providerAccounts.length > 0 && <DefaultModel editing={editing} data={data} refresh={refresh} />}
    <section className="settings-group">
      <h4 className="row spread">AI 平台
        <button type="button" data-setting-id="provider" className="text-button" aria-haspopup="dialog" onClick={() => setEditing({quick:true})}>+ 添加平台</button>
      </h4>
      {data.providerAccounts.length > 0 && <div className="settings-card">
        {data.providerAccounts.map(account => <AccountCard key={account.id} account={account} refresh={refresh} onEdit={() => setEditing(account)} />)}
      </div>}
    </section>
    {editing?.quick && <StewardSetup data={data} refresh={refresh} onReady={onReady}
      onClose={() => setEditing(null)} manage={() => setEditing({})} />}
    {editing && !editing.quick && <ProviderDialog account={editing.id ? editing : undefined} presets={data.presets} refresh={refresh} onClose={() => setEditing(null)} />}
  </div>;
}
