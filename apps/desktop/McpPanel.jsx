import { SettingsMetrics } from './components/SettingsMetrics.jsx';
import { StatusPill } from './components/StatusPill.jsx';
import { useEffect, useRef, useState } from 'react';
import { invoke, isDesktop } from './api.js';
import { Field, Form, Icon, errorText, toolLabel } from './ui.jsx';
import { InfoTip } from './components/InfoTip.jsx';
import McpIcon from './components/McpIcon.jsx';

export function McpCard({ entry, connection, refresh }) {
  const [open, setOpen] = useState(false), [values, setValues] = useState({});
  const [status, setStatus] = useState(''), [busy, setBusy] = useState(false);
  const local = connection?.transport === 'stdio';
  const configurable = Boolean(entry.fields?.length);
  async function toggle() {
    setBusy(true); setStatus('');
    try {
      // Enable only the saved connection. Never send an unfinished credential draft.
      await invoke('mcp:save', { id: entry.id, values: {}, enabled: !connection.enabled });
      await refresh();
    } catch (error) { setStatus(errorText(error)); }
    finally { setBusy(false); }
  }
  async function save(form) {
    setBusy(true); setStatus('');
    try {
      const enabled = connection ? connection.enabled : form.get('mode') !== 'disabled';
      await invoke('mcp:save', { id: entry.id, values, enabled });
      setValues({});
      await refresh();
      setStatus(isDesktop ? '配置已保存到本机安全存储。' : '预览配置已更新，刷新页面后重置。');
    } finally { setBusy(false); }
  }
  async function discover() {
    setBusy(true); setStatus('正在连接…');
    try {
      const result = await invoke('mcp:discover', { id: entry.id });
      setStatus(result.error ?? (result.names.length ? '可用工具 · ' + result.names.join('、') : '已连接，服务未提供工具。'));
    } catch (error) { setStatus(errorText(error)); }
    finally { setBusy(false); }
  }
  const test = connection?.enabled && isDesktop
    ? <button type="button" className="secondary-button" onClick={discover} disabled={busy}>测试连接并查看工具</button> : null;
  return <article className="mcp-card">
    <div className="mcp-summary setting-row"><McpIcon id={entry.id} />
      <div className="mcp-copy"><h4>{entry.title}</h4>
        {local && <InfoTip label={entry.title + '本机程序说明'} text="查看目录和调用工具会启动导入的本机程序。请仅启用可信配置。" />}
      </div>
      <div className="card-actions">
        {connection ? <input type="checkbox" role="switch" aria-label={'启用' + entry.title} checked={connection.enabled} disabled={busy} onChange={toggle} />
          : <StatusPill tone="muted">未配置</StatusPill>}
        {configurable ? <button type="button" className="secondary-button" aria-expanded={open} aria-controls={`mcp-${entry.id}`} disabled={busy} onClick={() => setOpen(!open)}>{open ? '收起' : '配置'}</button> : test}
      </div>
    </div>
    {open && <div id={`mcp-${entry.id}`} className="account-config">
      <Form label={connection ? '保存配置' : '保存并启用'} locked={busy} submit={save}
        footerStart={connection ? test : <button type="submit" name="mode" value="disabled" className="secondary-button" disabled={busy}>仅保存</button>}>
        {entry.fields.map(field => <Field key={field.key} label={`${field.label}${connection?.configuredFields?.includes(field.key) ? ' · 已保存' : field.required ? '' : '（可选）'}`}
          type={field.secret ? 'password' : 'text'} autoComplete="off" required={field.required && !connection?.configuredFields?.includes(field.key)}
          value={values[field.key] ?? ''} placeholder={connection?.configuredFields?.includes(field.key) ? '留空保留已保存配置' : field.placeholder}
          onChange={e => setValues(old => ({ ...old, [field.key]: e.target.value }))} />)}
      </Form>
    </div>}
    {status && <p className="status-message break" role="status">{status}</p>}
  </article>;
}
export default function McpPanel({ data, refresh, onOpenGrants }) {
  const [search, setSearch] = useState(''), [importing, setImporting] = useState(false), [raw, setRaw] = useState(''), [status, setStatus] = useState(''), [grants, setGrants] = useState(data.grants ?? []), [busyGrant, setBusyGrant] = useState(null);
  const file = useRef();
  useEffect(() => { let live = true; invoke('approval:listGrants').then(result => { if (live) setGrants(result); }).catch(e => { if (live) setStatus(errorText(e)); }); return () => { live = false; }; }, [data.grants]);
  const connections = data.mcpConnections ?? [];
  const entries = [...data.mcpCatalog, ...connections.filter(item => !data.mcpCatalog.some(entry => entry.id === item.id)).map(item => ({ ...item, summary: '从 JSON 或 URL 导入的 MCP 配置', fields: [] }))].filter(entry => `${entry.title} ${entry.summary}`.toLowerCase().includes(search.trim().toLowerCase()));
  const once = grants.filter(g => g.scope === 'approve_once');
  const persistent = grants.filter(g => g.scope === 'approve_project');
  return <div className="general-settings mcp-panel">
    <section className="settings-group"><h4>工具与授权</h4><div className="settings-card">
    <SettingsMetrics items={[
      ['已配置工具', connections.length], ['已启用', connections.filter(c => c.enabled).length],
      ['持续授权', persistent.length, persistent.length > 0 && <button className="text-button" onClick={onOpenGrants}>管理授权</button>],
    ]} />
    {once.length > 0 && <details className="settings-disclosure"><summary><strong>单次授权 · {once.length}</strong></summary>{once.map(grant => <div className="grant-detail row spread" key={grant.id}><div className="grant-copy"><strong>{toolLabel(grant.operation)}</strong><small>{data.projects.find(p => p.id === grant.projectId)?.name ?? '项目'}</small><small className="break">{grant.resource === '*' ? '项目内资料' : grant.resource}</small></div><button className="danger-text" disabled={busyGrant === grant.id} onClick={async () => { setBusyGrant(grant.id); try { await invoke('approval:revokeGrant', { grantId: grant.id }); setGrants(await invoke('approval:listGrants')); await refresh(); } catch (error) { setStatus(errorText(error)); } finally { setBusyGrant(null); } }}>撤销</button></div>)}</details>}
    </div></section>
    <section className="settings-group"><h4>MCP 服务</h4><div className="settings-card">
    <div className="skills-toolbar setting-row">{isDesktop && <InfoTip label="支持的操作" text="本方在职员工共用已启用的服务，外部伙伴不可用。凭据在本机加密保存。调用前核对服务目录，写入或外发须本人确认。" />}<div className="skill-search"><Icon name="search" size={16} /><input type="search" aria-label="搜索 MCP" placeholder="搜索工具" value={search} onChange={e => setSearch(e.target.value)} /></div><button className="secondary-button" aria-expanded={importing} onClick={() => setImporting(!importing)}>导入配置</button></div>
    {importing && <Form label="导入配置" onCancel={() => setImporting(false)} submit={async () => { await invoke('mcp:import', { raw }); setRaw(''); await refresh(); setImporting(false); setStatus('已导入并保持停用，核对来源后可启用。'); }}><Field label="MCP 配置（JSON）或服务网址链接（URL）"><textarea rows={5} required maxLength={16000} value={raw} onChange={e => setRaw(e.target.value)} placeholder={'粘贴 MCP 服务 URL 或包含 mcpServers 的 JSON'} /></Field><input ref={file} hidden type="file" accept=".json,application/json" onChange={async e => { const selected = e.target.files?.[0]; e.target.value = ''; if (!selected) return; if (selected.size > 16000) { setStatus('请选择 16 KB 以内的配置文件。'); return; } setRaw(await selected.text()); }} /><button className="secondary-button" type="button" onClick={() => file.current.click()}>选择 JSON 文件</button></Form>}
    {entries.map(entry => <McpCard key={entry.id} entry={entry} connection={connections.find(item => item.id === entry.id)} refresh={refresh} />)}{!entries.length && <p className="grant-empty">没有找到匹配的工具</p>}<p className="status-message" role="status">{status}</p>
    </div></section>
  </div>;
}
