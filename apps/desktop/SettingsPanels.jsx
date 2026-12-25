import { useState } from 'react';
import { StatusPill } from './components/StatusPill.jsx';
import { PlatformIcon, Field, Form } from './ui.jsx';
import { CustomSelect } from './components/Select.jsx';

export function NetworkPanel({ preferences = {}, savePreferences }) {
  const [network, setNetwork] = useState({ mode: 'p2p_only', customDomainUrl: '', customRelayUrl: '', allowBrowserGuestFallback: false, ...preferences.network });
  const [status, setStatus] = useState('');
  const change = patch => setNetwork(old => ({ ...old, ...patch }));
  return <details className="settings-disclosure network-settings"><summary data-setting-id="network"><strong>网络与自有服务器</strong><StatusPill tag tone="accent">{network.mode === 'domain_preferred' && network.customDomainUrl ? '自有域名优先' : '直连'}</StatusPill></summary><Form label="保存网络设置" submit={async () => { if (network.customDomainUrl && !/^https:\/\//i.test(network.customDomainUrl)) throw new Error('ipc/invalid-payload'); await savePreferences({ network }); setStatus('网络设置已保存，新邀请将使用此配置。'); }}>
    <Field row label="网络连接方式" hint="未填写 HTTPS 域名时使用直连。"><CustomSelect value={network.mode} options={[{ value: 'p2p_only', label: '直连' }, { value: 'domain_preferred', label: '自有域名优先' }]} onChange={mode => change({ mode })} /></Field>
    <Field row label="自有域名" type="url" placeholder="https://your-domain.example" value={network.customDomainUrl} maxLength={2048} onChange={e => change({ customDomainUrl: e.target.value.trim() })} />
    <Field row label="自定义盲中继地址" type="url" placeholder="可选，填写你部署的中继服务地址" value={network.customRelayUrl} maxLength={2048} onChange={e => change({ customRelayUrl: e.target.value.trim() })} />
    <label className="setting-row"><span>允许未安装客户端的访客通过浏览器临时加入</span><input type="checkbox" role="switch" checked={network.allowBrowserGuestFallback} onChange={e => change({ allowBrowserGuestFallback: e.target.checked })} /></label>
    {status && <p role="status" className="status-message">{status}</p>}
  </Form></details>;
}

export function IntegrationsPanel() {
  return <div className="stack im-list">{['飞书', '钉钉', 'Telegram'].map(name =>
    <article className="soft-card im-card" key={name}>
      <div className="im-heading">
        <PlatformIcon name={name} />
        <div className="im-description"><h4>{name}</h4>
        </div>
        <StatusPill tag>暂未开放</StatusPill>
      </div>
    </article>)}</div>;
}

export { default as UsagePanel } from './UsagePanel.jsx';
