import { SettingsMetrics } from './components/SettingsMetrics.jsx';
import { InfoTip } from './components/InfoTip.jsx';
import { useEffect, useState } from 'react';
import { invoke, isDesktop } from './api.js';
import { MultiSelect } from './components/Select.jsx';
import { Modal, errorText } from './ui.jsx';

const names = { employee: '员工模板包', skill: '技能包', team: '团队组合包' };
const errors = {
  'exchange/invalid': '分享包的格式、版本或内容不符合要求，请选用完整的分享包。',
  'exchange/too-large': '单个分享包超过 512 KB，请检查文件或单项内容。',
  'exchange/sensitive': '发现疑似私人信息、本机路径、凭据或管理指令。请检查所选内容，清理后再试。',
  'exchange/file': '无法读写分享包，请选择可访问的本地 .crewlink-pack 文件。',
  'exchange/exists': '文件已存在。请重新审阅，保存时换一个文件名。',
  'exchange/expired': '审阅已过期或同名项目发生变化，请重新审阅。',
};
function message(error) {
  return Object.entries(errors).find(([key]) => String(error?.message).includes(key))?.[1] ?? errorText(error);
}

export function ExchangeReview({ review, busy, decide }) {
  const [checked, setChecked] = useState(false);
  const { pack, direction, originalNames } = review;
  const exporting = direction === 'export';
  return <Modal title={exporting ? '审阅导出内容' : '审阅导入内容与权限'} onClose={event => {
    event?.preventDefault();
    if (!busy) void decide(false);
  }}>
    <div className="exchange-review">
      <div className="exchange-policy">
        <strong>{names[pack.kind]} · {pack.templates.length} 个岗位 · {pack.skills.length} 项技能</strong>
        {exporting
          ? <p>共 {review.partBytes.length} 个文件，合计 {review.partBytes.reduce((sum,n)=>sum+n,0).toLocaleString()} 字节
              {review.partBytes.length > 1 && <InfoTip label="分包说明" text="其余文件会在同一目录下依次加上 -2、-3 等编号，每个文件可单独导入。" />}</p>
          : <>
            {pack.templates.length > 0 && <p>岗位仅加入模板库，聘用时默认只读 <InfoTip label="岗位导入权限" text="导入不会聘用员工或创建项目。聘用后读取敏感资料前会先询问。" /></p>}
            {pack.skills.length > 0 && <p>新技能默认关闭 <InfoTip label="技能导入权限" text="在技能设置中启用后，所有本方员工都可以读取。" /></p>}
          </>}
      </div>
      <div className="inset-card inset-rows">{['templates', 'skills'].map(group => pack[group].map((item, index) => <article key={group + index}>
        <h4>{group === 'templates' ? '岗位' : '技能'} · {item.name}</h4>
        {originalNames[group][index] !== item.name && <p className="muted">原名「{originalNames[group][index]}」已占用，新建副本。</p>}
        <p>{item.role ?? item.description}</p>
        <pre>{item.prompt ?? item.body}</pre>
      </article>))}</div>
      <div className="row"><label className="exchange-ack"><input type="checkbox" checked={checked} disabled={busy} onChange={event => setChecked(event.target.checked)} />
        <span>{exporting ? '我已核对全部文字，确认可以分享' : '我已审阅全部内容和权限'}</span></label>
        <InfoTip label="分享包审阅说明" text={exporting ? '仅导出上方文字。请核对姓名、客户资料和内部信息。' : '请核对是否有绕过授权、读取私人资料或对外发送的指令。'} />
      </div>
      <div className="form-footer">
        <button type="button" className="secondary-button" disabled={busy} onClick={() => decide(false)}>{exporting ? '取消' : '拒绝导入'}</button>
        <button type="button" className="primary-button" disabled={busy || !checked} onClick={() => decide(true)}>{exporting ? '选择保存位置' : '确认导入'}</button>
      </div>
    </div>
  </Modal>;
}

export default function ExchangePanel({ pageActions = actions => actions, data, refresh }) {
  const [samples, setSamples] = useState([]), [review, setReview] = useState(null);
  const [templateKeys, setTemplates] = useState([]), [skillIds, setSkills] = useState([]);
  const [busy, setBusy] = useState(false), [dragging, setDragging] = useState(false);
  const [status, setStatus] = useState(''), [error, setError] = useState('');
  const templates = (data.employeeTemplates ?? []).filter(row => row.key !== 'assistant');
  const skills = (data.skills ?? []).filter(row => !['crewlink-setup', 'company-steward'].includes(row.id));
  useEffect(() => {
    let live = true;
    if (isDesktop) void invoke('exchange:catalog').then(list => { if (live) setSamples(list); })
      .catch(e => { if (live) setError(message(e)); });
    return () => { live = false; };
  }, []);
  async function prepare(channel, input, files) {
    if (busy || review) return;
    setBusy(true); setStatus(''); setError('');
    try {
      if (files) {
        if (files.length !== 1 || !files[0].name.toLowerCase().endsWith('.crewlink-pack')) throw new Error('exchange/file');
        if (files[0].size > 512 * 1024) throw new Error('exchange/too-large');
        const bytes = await files[0].arrayBuffer();
        try { input = { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }; }
        catch { throw new Error('exchange/invalid'); }
      }
      const result = await invoke(channel, input);
      if (!result.cancelled) setReview(result);
    } catch (e) { setError(message(e)); }
    finally { setBusy(false); }
  }
  async function decide(accept) {
    if (busy) return;
    setBusy(true);
    try {
      const result = await invoke('exchange:decide', { reviewId: review.reviewId, accept });
      if (result.cancelled) return;
      if (result.saved) { setStatus(result.files?'已保存 '+result.files+' 个分享包。':'分享包已保存到本机。'); setTemplates([]); setSkills([]); }
      else {
        const parts = [result.templates && result.templates + ' 个岗位模板', result.skills && result.skills + ' 项已关闭的技能'].filter(Boolean);
        setStatus('已导入 ' + parts.join('、') + '。');
        await refresh();
      }
    } catch (e) { setError(message(e)); }
    finally { setReview(null); setBusy(false); }
  }
  if (!isDesktop) return <p className="muted">请在桌面端审阅、导入或导出本地分享包。</p>;
  const count = templateKeys.length + skillIds.length;
  return <div className="general-settings compact-settings exchange-panel">
    <SettingsMetrics items={[[ '可导出岗位', templates.length ], [ '可导出技能', skills.length ], [ '已选', count ]]} />
    <section className="settings-group">
      <h4>导入分享包 <InfoTip label="导入分享包说明" text="拖入或选择 .crewlink-pack 文件（最大 512 KB），审阅内容和权限后再导入。" /></h4>
      <div className="inset-card inset-rows exchange-drop" data-dragging={dragging} onDragOver={event => {
          event.preventDefault(); event.stopPropagation(); setDragging(true);
        }} onDragLeave={() => setDragging(false)} onDrop={event => {
          event.preventDefault(); event.stopPropagation(); setDragging(false);
          void prepare('exchange:preview', {}, Array.from(event.dataTransfer.files));
        }}>
        <div className="setting-row"><span>{dragging ? '松开以审阅' : '本地文件'}</span>
          <button type="button" className="secondary-button" disabled={busy} onClick={() => prepare('exchange:preview', {})}>选择分享包</button>
        </div>
      </div>
    </section>
    {error && <p className="error" role="alert">{error}</p>}
    <p className="status-message" role="status">{status}</p>
    {samples.length > 0 && <section className="settings-group">
      <h4>离线示例库</h4>
      <div className="inset-card inset-rows">{samples.map(sample => <div key={sample.id} className="setting-row">
        <span>{sample.title} <InfoTip label={sample.title + '说明'} text={sample.detail} /></span>
        <button type="button" className="secondary-button" aria-label={'审阅' + sample.title} disabled={busy} onClick={() => prepare('exchange:preview', { sample: sample.id })}>审阅</button>
      </div>)}</div>
    </section>}
    <section className="settings-group">
      <h4>导出本地分享包 <InfoTip label="导出本地分享包说明" text="只导出所选文字，不含管理功能。岗位模板与技能需分别选择。超过 512 KB 时将自动分包，审阅后再保存。" /></h4>
      <div className="inset-card inset-rows">
        <div className="setting-row"><span>岗位模板</span><MultiSelect label="选择岗位模板" disabled={busy} value={templateKeys} onChange={setTemplates}
          options={templates.map(row => ({ value: row.key, label: row.name }))} /></div>
        <div className="setting-row"><span>技能</span><MultiSelect label="选择技能" disabled={busy} value={skillIds} onChange={setSkills}
          options={skills.map(row => ({ value: row.id, label: row.name }))} /></div>
        <div className="setting-row"><small>岗位 {templateKeys.length} · 技能 {skillIds.length}</small></div>
        {pageActions(<button type="button" className="primary-button" disabled={busy || !count} onClick={() => prepare('exchange:export', { templateKeys, skillIds })}>审阅并导出</button>)}
      </div>
    </section>
    {review && <ExchangeReview review={review} busy={busy} decide={decide} />}
  </div>;
}
