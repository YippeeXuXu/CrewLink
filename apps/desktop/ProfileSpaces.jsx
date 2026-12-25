import { StatusPill } from './components/StatusPill.jsx';
import { InfoTip } from './components/InfoTip.jsx';
import { useEffect, useState } from 'react';
import { SettingsMetrics } from './components/SettingsMetrics.jsx';
import { fileSize, shortDateTime } from './presentation.js';
import { invoke, isDesktop } from './api.js';
import { Field, Modal, errorText } from './ui.jsx';

const actions = { rename: '修改空间名称', create: '新建公司空间', switch: '切换公司空间', export: '导出加密备份', restore: '从备份恢复' };
const problems = {
  'profile/busy': '还有任务在处理，请等任务结束后再试。',
  'profile/invalid': '口令不正确，或备份已损坏、版本不兼容。',
  'profile/passphrase': '请设置至少 8 个字符的备份口令。',
  'profile/exists': '同名文件已存在，请换一个文件名。',
  'profile/duplicate': '已有同名空间，请换一个名称。',
  'profile/name': '请填写有效的空间名称。',
  'profile/changed': '文件或空间已变化，请重新选择。',
  'profile/restart': '重启失败，仍在使用原空间。',
  'profile/limit': '本机可用内存不足，请关闭其他应用后重试。',
  'profile/extension': '请选择扩展名为 .crewlink-backup 的文件。',
  'profile/unavailable': '无法读写本机资料，请检查文件和目录是否可用。',
};
function problem(error) {
  return Object.entries(problems).find(([key]) => String(error?.message).includes(key))?.[1] ?? errorText(error);
}

function BackupSummary({ summary }) {
  const { company, createdAt, employees, projects, messages, knowledge, skills, events, usage, apps, topics, meetings } = summary;
  return <div className="profile-backup-summary">
    <strong>{company}</strong>
    <small>{new Date(createdAt).toLocaleString('zh-CN')}</small>
    <p>{employees} 位员工 · {projects} 个项目 · {messages} 条消息 · {knowledge} 条记忆</p>
    <p>{topics} 个已保存话题 · {meetings} 场会议</p>
    <p>{skills} 项技能{apps > 0 && ` · ${apps} 个历史应用`} · {events} 条审计 · {usage} 条用量记录</p>
  </div>;
}

function BackupScope() {
  return <details className="profile-backup-scope">
    <summary>查看备份范围和恢复注意事项 <InfoTip label="备份范围说明" text="备份不含附件、交付文件和登录凭据。" /></summary>
    <p>包含员工和头像、自建项目索引、聊天正文、常用指令、可恢复的置顶记录、内部会话已保存的话题和会议记录、三层记忆、技能配置、工作记录、历史应用数据、用量和审计。</p>
    <p>临时讨论、外部会话的话题和会议、凭据和站点登录、外部协作与私聊、外部授权、同步目录中的技能、复盘技能的撤销记录、图片创作记录、附件和交付文件不会迁移。</p>
    <p>恢复后保留员工权限和项目上限。项目使用新的空目录，请另行复制工作文件、重新配置模型，并检查已停用的自定义技能。</p>
  </details>;
}

function SpaceAction({ action, profiles, onClose, onDone }) {
  const { kind, target } = action;
  const [name, setName] = useState(kind === 'rename' ? target.name : '');
  const [passphrase, setPassphrase] = useState('');
  const [confirm, setConfirm] = useState('');
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const restoring = kind === 'restore';
  const exporting = kind === 'export';
  const title = preview ? '核对备份清单' : actions[kind];
  const label = { rename: '保存名称', create: '新建空间', switch: '重启并切换', export: '选择保存位置…', restore: preview ? '恢复到新空间' : '选择备份文件…' }[kind];
  const named = kind === 'create' || kind === 'rename' || !!preview;

  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    if (named && !name.trim()) { setError('请填写空间名称。'); return; }
    if ((exporting || restoring) && passphrase.trim().length < 8) { setError(problems['profile/passphrase']); return; }
    if (exporting && confirm !== passphrase) { setError('两次输入的口令不一致。'); return; }
    setBusy(true);
    setError('');
    try {
      const payload = kind === 'rename' ? { id: target.id, name: name.trim() } : kind === 'create' ? { name: name.trim() } : kind === 'switch' ? { id: target.id } :
        preview ? { passphrase, name: name.trim(), ticket: preview.ticket } : { passphrase };
      const result = await invoke('profile:' + kind, payload);
      if (result.canceled) return;
      if (restoring && !preview) {
        setPreview(result);
        const base = result.summary.company.slice(0, 100) + '（恢复）';
        let candidate = base;
        for (let n = 2; profiles.some(item => item.name === candidate); n++) candidate = base + ' ' + n;
        setName(candidate);
        return;
      }
      setPassphrase(''); setConfirm('');
      onDone(kind, result);
    } catch (e) {
      if (preview && String(e?.message).includes('profile/changed')) setPreview(null);
      setError(problem(e));
    } finally { setBusy(false); }
  }
  const close = event => {
    if (busy) { event?.preventDefault(); return; }
    onClose();
  };
  return <Modal title={title} onClose={close}>
    <form className="profile-space-action" onSubmit={submit}>
      {kind === 'switch' && <p>请先保存工作，重启后将进入「{target.name}」。</p>}
      {preview && <BackupSummary summary={preview.summary} />}
      {named && <Field label={preview ? '新空间名称' : '空间名称'}
        hint={preview ? '恢复后可切换到新空间，原公司和备份文件会保留。' : kind === 'create' ? '新公司与空间同名，只有默认管家。创建后仍留在当前空间。' : '此名称仅用于本机切换空间，公司的对外名称保持不变。'}
        value={name} onChange={e => setName(e.target.value)} maxLength={120} required disabled={busy} />}
      {(exporting || restoring) && !preview && <>
        <Field label="备份口令" hint={exporting ? '请单独保管口令。忘记口令后无法恢复备份。' : '输入原备份口令，选择文件后先查看清单。'} type="password" autoComplete="off" placeholder="至少 8 个字符" required minLength={8} maxLength={256}
          value={passphrase} disabled={busy} onChange={e => setPassphrase(e.target.value)} />
        {exporting && <Field label="再次输入口令" type="password" autoComplete="off" required minLength={8} maxLength={256}
          value={confirm} disabled={busy} onChange={e => setConfirm(e.target.value)} />}
      </>}
      {(restoring || exporting) && <BackupScope />}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="row wrap">
        <button type="button" className="secondary-button" disabled={busy} onClick={close}>取消</button>
        <button type="submit" className="primary-button" disabled={busy}>{busy ? '正在处理…' : label}</button>
      </div>
    </form>
  </Modal>;
}

function CompanyProfile({ refresh }) {
  const [company, setCompany] = useState(null), [busy, setBusy] = useState(false);
  const [status, setStatus] = useState(''), [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    invoke('company:read').then(row => { if (live) setCompany(row); })
      .catch(e => { if (live) setError(errorText(e)); });
    return () => { live = false; };
  }, []);
  function edit(patch) {
    setCompany({ ...company, ...patch }); setStatus(''); setError('');
  }
  async function save(event) {
    event.preventDefault();
    if (!company?.name.trim() || busy) return;
    setBusy(true); setStatus(''); setError('');
    try {
      const patch = { name: company.name.trim(), description: company.description ?? '' };
      setCompany(await invoke('company:update', { patch }));
      await refresh?.();
      setStatus('已保存');
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  return <section className="settings-group">
    <h4>公司资料 <InfoTip text="供员工了解公司背景。修改公司名称不会更改本机空间名称。" /></h4>
    <form className="settings-card company-profile" onSubmit={save}>
      <Field row label="公司名称" value={company?.name ?? ''} required maxLength={200} disabled={!company || busy} onChange={event => edit({name:event.target.value})} />
      <Field row label="公司简介"><textarea value={company?.description ?? ''} rows="3" maxLength={64000} disabled={!company || busy} onChange={event => edit({description:event.target.value})} /></Field>
      <div className="setting-row"><span className={error ? 'error' : 'status-message'} role={error ? 'alert' : 'status'}>{error || status}</span>
        <button className="primary-button" type="submit" disabled={!company?.name.trim() || busy}>{busy ? '正在保存…' : '保存公司资料'}</button>
      </div>
    </form>
  </section>;
}

export default function ProfileSpaces({ refresh }) {
  const [profiles, setProfiles] = useState([]);
  const [action, setAction] = useState(null);
  const [status, setStatus] = useState('');
  const [summary, setSummary] = useState(null);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!isDesktop) return;
    let live = true;
    invoke('profile:list').then(items => { if (live) { setProfiles(items); setError(''); } })
      .catch(e => { if (live) setError(problem(e)); });
    return () => { live = false; };
  }, [revision]);
  if (!isDesktop) return <div className="general-settings"><CompanyProfile refresh={refresh} /><p className="muted">请在桌面端管理本机公司空间和加密备份。</p></div>;
  function done(kind, result) {
    setAction(null);
    setSummary(result.summary ?? null);
    if (kind === 'switch') { setStatus('正在重启并切换空间…'); return; }
    if (kind === 'export') { setStatus('加密备份已保存。'); setRevision(n => n + 1); return; }
    if (kind === 'rename') { setStatus('空间已改名为「' + result.name + '」。'); setRevision(n => n + 1); return; }
    setStatus('「' + result.name + '」已' + (kind === 'create' ? '创建' : '恢复') + '。');
    setRevision(n => n + 1);
  }
  const current = profiles.find(item => item.current);
  return <div className="profile-spaces general-settings compact-settings">
    <CompanyProfile refresh={refresh} />
    <section className="settings-group">
      <h4>本机公司空间 <InfoTip text="各空间独立保存员工、记忆和连接身份。切换时会重启应用。" /></h4>
      <div className="settings-card">
        {current && <SettingsMetrics items={[
          ['公司空间', profiles.length], ['数据库占用', fileSize(current.databaseBytes)],
          ['最近备份', current.lastBackupAt ? shortDateTime(current.lastBackupAt) : '暂无记录'],
        ]} />}
        <div className="setting-row" data-setting-id="spaces"><span>公司空间</span><button type="button" className="text-button" onClick={() => setAction({ kind: 'create' })}>新建空间</button></div>
        {profiles.map(item => <div className="setting-row" key={item.id}>
          <span>{item.name}</span><div className="row">
            <button type="button" className="secondary-button" aria-label={'修改空间名称 · ' + item.name} onClick={() => setAction({ kind: 'rename', target: item })}>改名</button>
            {item.current ? <StatusPill tag tone="accent">当前空间</StatusPill> :
              <button type="button" className="secondary-button" aria-label={'切换到' + item.name} onClick={() => setAction({ kind: 'switch', target: item })}>切换</button>}
          </div>
        </div>)}
      </div>
      {error && <p className="error" role="alert">{error}</p>}
    </section>
    <section className="settings-group">
      <h4>换机与备份 <InfoTip text="备份分块加密写入，恢复时会核验完整性并新建空间。请另行复制工作目录原文件，并妥善保管备份口令。" /></h4>
      <div className="settings-card">
        {['export','restore'].map(kind => <div className="setting-row" key={kind}>
          <span>{kind === 'export' ? '当前空间' : '恢复到新空间'}</span>
          <button type="button" className="secondary-button" onClick={() => setAction({ kind })}>{actions[kind]}</button>
        </div>)}
      </div>
      <p role="status" className="status-message">{status}</p>
      {summary && <BackupSummary summary={summary} />}
    </section>
    {action && <SpaceAction action={action} profiles={profiles} onClose={() => setAction(null)} onDone={done} />}
  </div>;
}
