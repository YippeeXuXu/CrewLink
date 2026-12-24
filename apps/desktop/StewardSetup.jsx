import { useState } from 'react';
import { invoke } from './api.js';
import { Avatar, errorText } from './ui.jsx';

export async function enableDeepSeek(data, apiKey, call = invoke) {
  const baseUrl = 'https://api.deepseek.com/v1', apiKind = 'openai-compatible', modelId = 'deepseek-chat';
  const endpoint = { baseUrl, apiKind, apiKey:apiKey.trim() };
  if (!endpoint.apiKey) throw new Error('provider/missing-key');
  const result = await call('provider:testConnection', { ...endpoint, modelId });
  if (!result.ok) return result;
  // Only reuse an uncredentialed DeepSeek slot. Preserve existing private accounts.
  const slot = data.providerAccounts.find(a => a.vendor === 'deepseek' && a.baseUrl === baseUrl && !a.hasApiKey);
  const saved = await call('provider:saveAccount', {
    ...endpoint, vendor:'deepseek', enabled:true, ...(slot ? { id:slot.id } : { label:'DeepSeek' }),
    manualModels:[...new Set([...(slot?.manualModels ?? []), modelId])],
  });
  await call('defaultModel:save', { providerAccountId:saved.id, modelId, reasoningEffort:'off' });
  const steward = data.employees.find(e => e.id === 'steward');
  if (steward?.providerAccountId || steward?.modelId) {
    await call('employee:update', { employeeId:'steward', patch:{providerAccountId:null, modelId:null, reasoningEffort:'inherit'} });
  }
  return { ok:true, id:saved.id };
}

export default function StewardSetup({ data, employee, hasModel, latest, refresh, openModels, onReady }) {
  const [connected, setConnected] = useState(null);
  const [busy, setBusy] = useState(false), [error,setError] = useState('');
  if (hasModel) return connected && connected.latest === latest && connected.id === data.defaultModelConfig?.providerAccountId
    ? <div className="setup-success" role="status">✅ DeepSeek 已连通</div> : null;
  async function submit(event) {
    event.preventDefault();
    const input = event.currentTarget.elements.secret;
    if (busy || !input.value.trim()) return;
    setBusy(true); setError('');
    try {
      const result = await enableDeepSeek(data,input.value);
      if (!result.ok) { setError(result.message || '连接失败，请检查密钥和余额。'); return; }
      input.value = '';
      setConnected({id:result.id,latest});
      await refresh();
      onReady();
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  function open(url) {
    invoke('system:openExternal',{url}).catch(()=>setError('无法打开浏览器，请稍后重试。'));
  }
  return <article className="steward-setup">
    <Avatar {...employee} size={36}/>
    <div><strong>{employee.name}</strong>
      <form className="soft-card setup-steps" onSubmit={submit} aria-busy={busy}>
        <section><h3>第 1 步 · 注册 DeepSeek 开放平台</h3>
          <button type="button" className="secondary-button" onClick={()=>open('https://platform.deepseek.com')}>去 DeepSeek 开放平台注册 ↗</button></section>
        <section><h3>第 2 步 · 充值并创建密钥</h3>
          <button type="button" className="secondary-button" onClick={()=>open('https://platform.deepseek.com/api_keys')}>去充值与创建密钥 ↗</button></section>
        <section><h3>第 3 步 · 贴入密钥一键连通</h3>
          <input name="secret" aria-label="DeepSeek 密钥" type="password" placeholder="sk-..." required pattern=".*\S.*" maxLength={16384} autoComplete="off" disabled={busy}/>
          {error && <p className="error" role="alert">{error}</p>}
          <div className="row"><button className="primary-button" disabled={busy}>{busy ? '正在测试…' : '测试并启用 DeepSeek'}</button>
            <button type="button" disabled={busy} className="text-button" onClick={openModels}>配置其他模型</button></div>
        </section>
      </form>
    </div>
  </article>;
}
