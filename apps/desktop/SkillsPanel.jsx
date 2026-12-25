import { useEffect, useRef, useState } from 'react';
import { invoke } from './api.js';
import { Icon, errorText } from './ui.jsx';
import { InfoTip } from './components/InfoTip.jsx';
import Markdown from './components/Markdown.jsx';
import { ActionMenu } from './components/Select.jsx';

const sourceLabels = { builtin: '内置', imported: '本地导入', custom: '自定义', synced: '本机同步' };
const initialContent = '---\nname: 新技能\ndescription: 描述这个技能能帮助员工完成什么\n---\n\n# 操作指南\n\n';

const filters = { all:'全部', enabled:'已启用', builtin:'内置', synced:'本机同步', custom:'自定义' };

// Examples are display copy only. Never inject them into skill content.
const skillExamples = {
  'crewlink-setup':'帮我检查为什么新员工收不到消息',
  'company-steward':'组一个三人小组筹备发布会',
  'biz-objection':'客户觉得贵，帮我拟一段回复',
  'cs-escalation':'把这次故障整理给技术同事',
  'cs-triage':'按紧急程度排一下今天的工单',
  'cs-value-review':'看看哪些客户需要优先回访',
  'diagram-design':'把报销审批步骤画成流程图',
  'growth-random-test':'比较两版落地页需要多少访客',
  'humanizer-zh':'把这份通知改得自然一点',
  'org-raci':'列出每个环节由谁负责、谁拍板',
  'org-vendor':'对比两家供应商的续约报价',
  reconciliation:'找出流水和明细账的差额',
  'review-contract':'按公司底线核对这份采购合同',
  'tech-adr':'记录这次选型的理由和代价',
  'tech-api':'检查重复提交会不会多扣款',
  'tech-charts':'用图表比较各地区季度销售额',
  'tech-debug':'定位导出报表时偶尔失败的原因',
  'tech-handoff':'补齐这个页面的加载和失败状态',
  'tech-migration':'梳理旧版本下线前的检查项',
  'tech-profile':'看看这批数据能否用来做月报',
  'tech-spec':'把这个需求拆成可验收的条件',
  'tech-synthesis':'归纳这五份访谈里的共同诉求',
  'tech-ux-copy':'改写登录失败后的操作提示',
  'tech-validate':'复算周报里的同比增长率',
  'tech-vitals':'找出首页加载慢的原因',
  'work-preflight':'开始前检查资料是否齐全',
};

export function SkillCard({ skill, refresh, onCancel, isOpen, onExpand }) {
  const [draft, setDraft] = useState(skill ?? { content: initialContent, enabled: true });
  const [localOpen, setLocalOpen] = useState(!skill), [busy, setBusy] = useState(false), [status, setStatus] = useState(''), [confirmDelete, setConfirmDelete] = useState(false);
  const expanded = isOpen ?? localOpen;
  const [viewBody, setViewBody] = useState(false), [editing, setEditing] = useState(!skill);
  const bytes = editing ? new TextEncoder().encode(draft.content).length : 0;
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const builtin = skill?.source === 'builtin', synced = skill?.source === 'synced';
  useEffect(() => {
    if (!skill) return;
    setDraft(old => ({
      ...old,
      enabled: skill.enabled,
      ...(editingRef.current ? {} : { content: skill.content }),
    }));
  }, [skill?.id, skill?.enabled, skill?.content]);
  const change = patch => setDraft(old => ({ ...old, ...patch }));
  async function savePatch(patch, successMessage = '') {
    const previous = draft;
    const next = { ...draft, ...patch };
    setDraft(next); setBusy(true); setStatus('');
    try {
      // Toggling a setting must never commit a text draft that is still being edited.
      const saved = await invoke('skill:save', { id: skill.id, ...patch });
      setDraft({ ...next, ...saved, content: next.content });
      await refresh();
      if (successMessage) setStatus(successMessage);
      return true;
    } catch (e) {
      setDraft(previous);
      setStatus(errorText(e));
      return false;
    } finally {
      setBusy(false);
    }
  }
  async function restore() {
    setBusy(true); setStatus('');
    try {
      const saved = await invoke('skill:restoreDefault', { id:skill.id });
      setDraft(saved); await refresh();
    } catch (error) { setStatus(errorText(error)); }
    finally { setBusy(false); }
  }
  async function toggle() {
    await savePatch({ enabled: !draft.enabled });
  }
  async function saveBody() {
    if (!skill) {
      setBusy(true); setStatus('');
      try { const saved = await invoke('skill:save', { content: draft.content, enabled: draft.enabled }); setDraft(saved); await refresh(); onCancel?.(); }
      catch (e) { setStatus(errorText(e)); }
      finally { setBusy(false); }
      return;
    }
    if (await savePatch({ content: draft.content }, '正文已保存。')) setEditing(false);
  }
  return <article className="skill-card" data-expanded={expanded}>
    {skill ? <div className="skill-summary">
      <div className="skill-heading">
        <button type="button" className="skill-open" aria-expanded={expanded}
          aria-label={expanded ? `收起${skill.name}` : `配置${skill.name}`} onClick={()=>onExpand ? onExpand(!expanded) : setLocalOpen(!expanded)}>
          <span className="skill-icon"><Icon name="skill" size={20} /></span>
          <span className="skill-title"><span title={skill.name}>{skill.name}</span>
            <span className="skill-source ui-tag">{sourceLabels[skill.source]}{skill.customized && ' · 已修改'}</span>
          </span>
        </button>
        <label className="skill-switch"><input type="checkbox" role="switch" aria-label={`启用${skill.name}`} checked={draft.enabled} disabled={busy} onChange={toggle} /></label>
      </div>
      <span className="skill-description" title={skill.description}>{skill.description?.match(/^[^。！？\n]+[。！？]?/)?.[0] || skill.description}</span>
      <span className="catalog-example">这样吩咐它「{builtin && !skill.customized && Object.hasOwn(skillExamples,skill.id) ? skillExamples[skill.id] : `用“${skill.name}”处理这份材料`}」</span>
    </div> : <h4>新建技能</h4>}
    {expanded && <div className="skill-detail">
      {skill && <dl className="skill-metadata">
        <div><dt>名称</dt><dd>{skill.name}</dd></div>
        <div><dt>来源</dt><dd>{sourceLabels[skill.source]}</dd></div>
        {synced && skill.syncedAt && <div><dt>最近同步</dt><dd><time dateTime={new Date(skill.syncedAt).toISOString()}>{new Date(skill.syncedAt).toLocaleString('zh-CN',{hour12:false})}</time></dd></div>}
        <div><dt>说明</dt><dd>{skill.description}</dd></div>
      </dl>}
      <div className="settings-group-body skill-setting-rows">
        <div className="setting-row">
          <span>技能正文 {synced && <InfoTip label="本机同步技能说明" text="正文由本机技能目录管理，请修改源文件后重新同步。" />}</span>
          {skill ? <div className="skill-body-actions">
            <button type="button" className="text-button" aria-expanded={viewBody} disabled={busy || editing} onClick={() => setViewBody(!viewBody)}>{viewBody ? '收起正文' : '查看正文'}</button>
            {builtin && skill.customized && !editing && <button type="button" className="text-button" disabled={busy} onClick={restore}>恢复默认</button>}
            {!synced && !editing && <button type="button" className="text-button" disabled={busy} onClick={() => { setViewBody(false); setEditing(true); }}>编辑正文</button>}
          </div> : <span className="muted">新建</span>}
        </div>
      </div>
      {skill && viewBody && !editing && <div className="skill-body-preview"><Markdown text={draft.content.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '')} /></div>}
      {!synced && editing && <div className="skill-body-editor">
        <textarea className="skill-content" aria-label="技能正文" rows={Math.min(24, Math.max(8, draft.content.split('\n').length))} spellCheck={false} disabled={busy} value={draft.content} onChange={e => change({ content: e.target.value })} />
        <small className={bytes>262144?'error':'muted'}>UTF-8 · {bytes.toLocaleString()} / 262,144 字节{bytes>262144?'，请精简后再保存':''}</small>
        <div className="skill-editor-actions">
          <button type="button" className="secondary-button" disabled={busy} onClick={() => { if (!skill) { onCancel?.(); return; } change({ content: skill.content }); setEditing(false); setStatus(''); }}>取消</button>
          <button type="button" className="primary-button" disabled={busy || bytes>262144} onClick={saveBody}>{busy ? '正在保存…' : skill ? '保存正文' : '保存技能'}</button>
        </div>
      </div>}
      {!builtin && skill && <div className="skill-delete-bar">
        {confirmDelete ? <><span>删除「{skill.name}」？</span><button type="button" className="quiet-button" disabled={busy} onClick={() => setConfirmDelete(false)}>取消</button><button type="button" className="danger-text" disabled={busy} onClick={async () => { setBusy(true); try { await invoke('skill:delete', { id: skill.id }); await refresh(); } catch (e) { setStatus(errorText(e)); } finally { setBusy(false); } }}>确认删除</button></> : <button type="button" className="danger-text" disabled={busy} onClick={() => setConfirmDelete(true)}>删除技能</button>}
      </div>}
    </div>}
    {status && <p role="status" className="status-message">{status}</p>}
  </article>;
}

export default function SkillsPanel({ pageActions = actions => actions, data, refresh }) {
  const [search, setSearch] = useState(''), [adding, setAdding] = useState(false), [busy, setBusy] = useState(false), [status, setStatus] = useState('');
  const [filter,setFilter] = useState('all'), [openId,setOpenId] = useState(null);
  const query = search.trim().toLocaleLowerCase();
  const matches = (data.skills ?? [])
    .filter(skill => `${skill.name} ${skill.description}`.toLocaleLowerCase().includes(query))
    .map(skill => ({
      skill, enabled:skill.enabled,
      source:skill.source === 'imported' ? 'custom' : skill.source,
    }));
  const counts = { all:matches.length, enabled:0, builtin:0, synced:0, custom:0 };
  for (const row of matches) {
    counts[row.source]++;
    if (row.enabled) counts.enabled++;
  }
  const skills = matches.filter(row=>filter==='all' || (filter==='enabled' ? row.enabled : filter===row.source))
    .sort((a,b)=>Number(b.enabled)-Number(a.enabled));
  async function syncLocal() {
    setBusy(true); setStatus('正在扫描本机技能…');
    try { const result = await invoke('skill:syncLocal'); await refresh(); setStatus(`本机技能 · 已同步 ${result.synced} 个 · 新增 ${result.added} 个 · 更新 ${result.updated} 个 · 移除 ${result.removed} 个`); }
    catch (e) { setStatus(errorText(e)); } finally { setBusy(false); }
  }
  async function importSkill() {
    setBusy(true); setStatus('');
    try { const picked = await invoke('dialog:pickSkillPath'); if (picked?.path) { await invoke('skill:importFromPath', { path: picked.path }); await refresh(); setStatus('技能已导入。'); } } catch (e) { setStatus(errorText(e)); } finally { setBusy(false); }
  }
  return <div className="stack skills-panel"><div className="skills-toolbar"><div className="skill-search"><Icon name="search" size={16} /><input type="search" aria-label="搜索技能" placeholder="搜索技能" value={search} onChange={e => setSearch(e.target.value)} /></div>{pageActions(<><button className="primary-button" disabled={adding} onClick={() => setAdding(true)}>新建技能</button><ActionMenu label="更多技能操作"><button type="button" role="menuitem" disabled={busy} onClick={syncLocal}>同步本机技能</button><button type="button" role="menuitem" disabled={busy} onClick={importSkill}>导入技能</button></ActionMenu></>)}</div>
    <div className="catalog-filters skill-filters" role="group" aria-label="筛选技能">
      {Object.entries(filters).map(([key,label])=><button key={key} type="button" aria-pressed={filter===key}
        onClick={()=>setFilter(key)}>{label}<small>{counts[key]}</small></button>)}
      <InfoTip label="技能使用范围" text="本方员工共用，外部会话仅可用未修改的内置业务技能。" />
    </div>
    {status && <p role="status" className="status-message">{status}</p>}
    {adding && <SkillCard refresh={refresh} onCancel={() => setAdding(false)} />}
    <div className="catalog-grid skill-list">
      {skills.map(({skill}) => <SkillCard key={skill.id} skill={skill}
        isOpen={openId===skill.id} onExpand={open=>setOpenId(open ? skill.id : null)}
        refresh={refresh} />)}
    </div>
    {!skills.length && <p className="panel-empty">{search || filter!=='all' ? '没有找到匹配的技能。' : '暂无技能'}</p>}
  </div>;
}
