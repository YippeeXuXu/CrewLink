import { useRef, useState } from 'react';
import { invoke } from './api.js';
import { Avatar, Modal, errorText } from './ui.jsx';
import { CustomSelect } from './components/Select.jsx';
import { isLoopbackUrl } from '../../packages/shared/provider-auth.js';

const welcomeKey = 'crewlink.welcome.dismissed';
const steps = [
  ['认识默认管家', '我是你的工作助手。写通知、整理待办、找同事，都可以直接跟我说。'],
  ['把文件拖进来', '把表格拖到对话里，说“帮我查查有没有重复报销”。没有文件也能直接交办。'],
  ['一句话拉群', '试着说“帮我建个春季活动群，找一位文案和一位数据分析师”。'],
];

export function WelcomeSteps() {
  const [step, setStep] = useState(() => {
    try { return localStorage.getItem(welcomeKey) ? -1 : 0; } catch { return 0; }
  });
  function dismiss() {
    setStep(-1);
    try { localStorage.setItem(welcomeKey, '1'); } catch { /* Storage disabled in this profile. */ }
  }
  if (step < 0) return null;
  return <section className="welcome-steps" aria-label="首次使用">
    <div className="row spread">
      <strong aria-live="polite"><span>{step + 1} / 3</span> {steps[step][0]}</strong>
      <button className="text-button" type="button" onClick={dismiss}>跳过</button>
    </div>
    <p>{steps[step][1]}</p>
    <div className="row">
      {step > 0 && <button className="quiet-button" type="button" onClick={()=>setStep(step-1)}>上一步</button>}
      <button className="secondary-button" type="button" onClick={step === 2 ? dismiss : ()=>setStep(step+1)}>
        {step === 2 ? '知道了' : '下一步'}
      </button>
    </div>
  </section>;
}

// The additional brands use the existing custom account contract.
const brands = [
  ['deepseek', 'DeepSeek', 'deepseek-v4.1-flash', 'https://api.deepseek.com/v1'],
  ['qwen', '通义千问', 'qwen-plus', 'https://dashscope.aliyuncs.com/compatible-mode/v1'],
  ['doubao', '豆包', 'doubao-seed-2-0-lite-260428', 'https://ark.cn-beijing.volces.com/api/v3'],
  ['glm', '智谱', 'glm-4.5-flash', 'https://open.bigmodel.cn/api/paas/v4'],
  ['kimi', 'Kimi', 'kimi-k2.5', 'https://api.moonshot.cn/v1'],
  ['openai', 'OpenAI', 'gpt-4.1-mini', 'https://api.openai.com/v1'],
  ['anthropic', 'Claude', 'claude-haiku-4-5', 'https://api.anthropic.com'],
];

function brandConfig([id, label, modelId, url], presets = []) {
  const preset = presets.find(p => p.id === id);
  return { label, modelId, baseUrl: preset?.baseUrl ?? url,
    vendor: ['deepseek', 'openai', 'anthropic'].includes(id) ? id : 'custom',
    apiKind: preset?.apiKind ?? (id === 'anthropic' ? 'anthropic' : 'openai-compatible') };
}

export default function StewardSetup({ data, employee, hasModel, latest, refresh, onReady, onClose, manage }) {
  const [config, configure] = useState(() => brandConfig(brands[0], data.presets));
  const [connected, setConnected] = useState(null);
  const [busy, setBusy] = useState(false), [error,setError] = useState('');
  const secret = useRef(null), pending = useRef(false), savedId = useRef(null);
  const { label, vendor, baseUrl, apiKind, modelId } = config;
  const local = isLoopbackUrl(baseUrl);
  if (hasModel) return connected && connected.latest === latest && connected.id === data.defaultModelConfig?.providerAccountId
    ? <div className="setup-success" role="status">{label} 已连通</div> : null;

  function change(next) {
    if (next.baseUrl !== baseUrl || next.apiKind !== apiKind) secret.current.value = '';
    savedId.current = null;
    configure(next);
    setError('');
  }
  async function submit(event) {
    event.preventDefault();
    const input = event.currentTarget.elements.secret;
    const key = input.value.trim();
    if (pending.current || (!key && !local)) return;
    if (!label.trim() || !modelId.trim()) { setError('请在高级配置中填写名称和模型。'); return; }
    pending.current = true; setBusy(true); setError('');
    try {
      const endpoint = { baseUrl:baseUrl.trim(), apiKind, ...(key && {apiKey:key}) };
      const model = modelId.trim();
      const result = await invoke('provider:testConnection', { ...endpoint, modelId:model });
      if (!result?.ok) {
        setError(result?.status === 401 || result?.status === 403 ? '请检查 API Key 是否正确，以及是否已开通所选模型。'
          : '暂时无法连接，请检查网络、密钥和模型使用权限。');
        return;
      }
      // Reuse only the empty first-run slot, or this form's own partially saved account.
      const slot = !onClose && vendor !== 'custom' && data.providerAccounts.find(a =>
        a.vendor === vendor && a.baseUrl === baseUrl && !a.hasApiKey);
      const id = savedId.current ?? slot?.id;
      const saved = await invoke('provider:saveAccount', {
        ...endpoint, vendor, enabled:true, ...(id ? { id } : { label:label.trim() }),
        manualModels:[...new Set([...(slot?.manualModels ?? []), model])],
      });
      savedId.current = saved.id;
      await invoke('defaultModel:save', { providerAccountId:saved.id, modelId:model, reasoningEffort:'off' });
      const steward = data.employees.find(e => e.id === 'steward');
      if (steward?.providerAccountId || steward?.modelId) {
        await invoke('employee:update', { employeeId:'steward', patch:{providerAccountId:null, modelId:null, reasoningEffort:'inherit'} });
      }
      input.value = '';
      setConnected({id:saved.id,latest});
      await refresh();
      onReady();
    } catch (e) { setError(errorText(e)); }
    finally { pending.current = false; setBusy(false); }
  }
  const close = () => { if (!pending.current) onClose(); };
  const platformFields = <>
    <div className="brand-options" role="group" aria-label="选择 AI 平台">
      {brands.map(brand => <button key={brand[0]} type="button" className="secondary-button"
        aria-pressed={label === brand[1] && baseUrl === brandConfig(brand, data.presets).baseUrl}
        onClick={() => { change(brandConfig(brand, data.presets)); secret.current.focus(); }}>{brand[1]}</button>)}
    </div>
    <label className="field"><span>API Key</span>
      <input ref={secret} name="secret" data-initial-focus="true" aria-label="API Key" type="password" placeholder={local ? '本机接口可留空' : '粘贴 ' + label + ' 的 API Key'}
        required={!local} pattern={local ? undefined : '.*\\S.*'} maxLength={16384} autoComplete="off" spellCheck={false}/></label>
    {vendor === 'deepseek' && <button type="button" className="text-button" onClick={() =>
      invoke('system:openExternal',{url:'https://platform.deepseek.com/api_keys'}).catch(()=>setError('无法打开浏览器，请稍后重试。'))}>去 DeepSeek 创建密钥 ↗</button>}
    <details className="settings-disclosure">
      <summary>自定义 / 高级配置</summary>
      <div className="provider-config">
        <label className="field">配置名称<input required maxLength={120} value={label} onChange={e=>change({...config,label:e.target.value})}/></label>
        <label className="field">接入方式<CustomSelect aria-label="接入方式" value={apiKind} options={[{value:'openai-compatible',label:'OpenAI 兼容'},{value:'anthropic',label:'Anthropic'}]}
          onChange={value=>change({...config,apiKind:value,vendor:'custom'})}/></label>
        <label className="field">服务地址（Base URL）<input type="url" required maxLength={2048} value={baseUrl}
          onChange={e=>change({...config,baseUrl:e.target.value,vendor:'custom'})}/></label>
        <label className="field">手动模型 ID<input required maxLength={256} value={modelId} onChange={e=>change({...config,modelId:e.target.value})}/></label>
        {manage && <button type="button" className="text-button" onClick={manage}>更多平台与模型清单</button>}
      </div>
    </details>
  </>;
  const form = <form className={onClose ? 'setup-steps' : 'soft-card setup-steps'} onSubmit={submit} aria-busy={busy}>
    <fieldset disabled={busy} className="modal-fieldset">
      <h3>选择 AI 平台</h3>
      {onClose ? <div className="inset-card inset-rows">{platformFields}</div> : platformFields}
      <p>连接成功后将设为默认模型，管家也会使用它。</p>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="row">{onClose && <button type="button" className="secondary-button" onClick={close}>取消</button>}
        <button className="primary-button" disabled={busy}>{busy ? '正在连接…' : '完成并开聊'}</button></div>
    </fieldset>
  </form>;
  if (onClose) return <Modal title="添加平台" onClose={close}>{form}</Modal>;
  return <article className="steward-setup">
    <Avatar {...employee} size={36}/>
    <div><strong>{employee.name}</strong>{form}</div>
  </article>;
}
