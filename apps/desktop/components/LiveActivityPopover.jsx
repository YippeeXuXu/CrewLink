import CommandJob from './CommandJob.jsx';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Avatar, Icon } from '../ui.jsx';
import { retryLabel } from '../../../packages/shared/tool-status.js';
import { phaseLabels } from '../chat-state.js';
import { searchPreviewText } from '../../../packages/shared/search-preview.js';

const actions = {
  crewlink_get_auto_memory:'查看自动记忆', crewlink_update_auto_memory:'管理自动记忆',
  crewlink_update_meeting_transcription:'修改会议转写设置', crewlink_update_light_mode:'修改轻量模式',
  crewlink_update_prompt_optimizer: '修改提示词优化设置',
  crewlink_update_compaction: '修改会话压缩设置',
  read_project_files:'批量阅读项目资料', read_local_files:'批量阅读文件', search_project_files:'检索项目资料', search_local_files:'检索文件',
  edit_project_file:'修改项目文件', edit_local_file:'修改文件', crewlink_batch_update_employees:'批量配置员工',
  list_project_files: '查找项目资料', list_local_directory: '查找资料',
  read_project_file: '阅读项目资料', read_local_file: '阅读文件', read_local_document: '阅读文档',
  read_chat_attachment: '查看附件', read_skill: '查阅工作指引',
  create_deliverable: '准备交付文件', write_project_file: '编写项目文件', write_local_file: '编写文件',
  create_local_directory: '整理文件夹', move_local_file: '整理文件', copy_local_file: '复制文件', delete_local_file: '整理文件',
  web_search: '搜索公开资料', web_fetch: '阅读网页', read_public_github: '查阅公开资料',
  run_shell: '处理本机任务', mcp_read: '查阅资料', mcp_write: '调用外部工具',
  delegate_review: '复核内容', propose_memory: '整理记忆建议',
  ask_user_choice: '整理选项', business_catalog: '查看应用', business_draft: '起草业务应用',
  crewlink_plan_team: '安排分工', crewlink_propose_team_setup: '安排分工',
};

// Use only public reply text. Never render thinking, tool arguments, logs or raw activity details.
function prose(text = '') {
  return text.replace(/(`{3,}|~{3,})[\s\S]*?(?:\1|$)/g, '').replace(/`[^`\n]*(?:`|$)/gm, '')
    .split(/\r?\n/).filter(line => !/^\s*(?:[$%>{\[]|[A-Z]:\\|[~/]|\w+@\S+|[\w.-]+(?:\s*$|\s+[-/]))/i.test(line)
      && !/\b(?:[a-z]+_[a-z_]+|bash|zsh|sh|powershell|curl|git|npm|npx|node|python\d*|sudo|ls|cat|cd|pwd|rg|grep|find|echo|rm|touch|mkdir|chmod)\b|&&|\|\||--\w|<\/?tool/i.test(line))
    .map(line => searchPreviewText(line)).filter(Boolean).join('\n');
}
function currentAction(run) {
  // Only structured facts from the engine. Raw details can contain local paths or errors.
  const tools = Object.values(run.tools ?? {});
  const tool = tools.findLast(entry => entry.status === '正在执行');
  if (tool?.fileName) return '正在读取 ' + tool.fileName;
  if (tool) return '正在' + (actions[tool.name] ?? (tool.name.startsWith('crewlink_') ? '整理团队安排' : '处理操作')) + '…';
  const last = tools.at(-1);
  if (last?.count != null && run.phase !== 'typing') return '检索命中 ' + last.count + ' 条' + (last.truncated ? '（还有更多）' : '');
  return '';
}
function activityText(run, card) {
  if (run.phase === 'compacting' && !card) return {summary:phaseLabels.compacting,output:phaseLabels.compacting};
  const output = prose(run.text) || prose(run.progressText);
  const question = card?.kind === 'choice' && prose(card.question ?? card.questions?.[0]?.question);
  const latest = output.split(/(?<=[。！？!?])|(?<=\.)\s+|\n/).map(s => s.trim()).filter(Boolean).at(-1);
  const action = currentAction(run);
  const ack = run.steeringApplied && '你的补充已带入本轮';
  const summary = card ? (question ? '等你选择 · ' + question : '等你确认') :
    retryLabel(run.retry) || action || ack || latest || phaseLabels[run.phase] || '正在处理…';
  return { summary, output:question || retryLabel(run.retry) || [output,action,ack].filter(Boolean).join('\n') || summary };
}

function elapsedTime(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':');
}

export default function LiveActivityPopover({ runs, employees, group = false, cards = [], onHandle, onChain, onStop }) {
  const [peek, setPeek] = useState(false), [focus, setFocus] = useState(null);
  const [now, setNow] = useState(Date.now);
  const previous = useRef([]), starts = useRef(new Map());
  const trigger = useRef(), panel = useRef(), output = useRef();
  const pausedOutput = useRef(null);
  const live = runs.length > 0;
  const [hidden, setHidden] = useState(!live);
  const shown = live ? runs : previous.current;
  const rows = new Map(), workers = new Map(), running = [];
  for (const run of shown) {
    const key = run.employeeId ?? run.runId;
    const card = cards.find(item => item.runId === run.runId);
    const previous = rows.get(key);
    if (!previous || (!previous.card && run.phase !== 'queued')) rows.set(key, { run, card });
    if (!card && run.phase !== 'awaiting_confirmation') {
      running.push(run);
      if (!workers.has(key) || workers.get(key).phase==='queued') workers.set(key, run);
    }
  }
  const focused = rows.has(focus) ? focus : null;
  function close() { setPeek(false); setFocus(null); }
  useEffect(() => {
    if (focus && !focused) setFocus(null);
  }, [focus, focused]);
  useEffect(() => {
    if (!peek || !live) return;
    const outside = event => {
      if (!panel.current?.contains(event.target) && !trigger.current?.contains(event.target)) close();
    };
    const escape = event => {
      if (event.key !== 'Escape' || event.isComposing) return;
      close();
      trigger.current?.focus?.();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', escape);
    };
  }, [peek, live]);
  useEffect(() => {
    if (!live) {
      close();
      const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
      const finish = () => { previous.current = []; setHidden(true); };
      if (motion.matches) { finish(); return; }
      motion.addEventListener('change', finish);
      return () => motion.removeEventListener('change', finish);
    }
    setHidden(false);
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  useEffect(() => {
    starts.current = new Map(runs.map(r => [r.runId, r.startedAt ?? starts.current.get(r.runId) ?? Date.now()]));
    if (runs.length) previous.current = runs;
  }, [runs]);
  const focusedRun = rows.get(focused)?.run;
  useLayoutEffect(() => {
    if (pausedOutput.current !== focusedRun?.runId) {
      pausedOutput.current = null;
      if (focusedRun && output.current) output.current.scrollTop = output.current.scrollHeight;
    }
  }, [focused, focusedRun]);
  if ((!live && hidden) || !shown.length) return null;
  const person = run => employees.find(e => e.id === run.employeeId) ?? { name:run.employeeName ?? '员工' };
  const elapsed = run => elapsedTime(now - (run.startedAt ?? starts.current.get(run.runId) ?? now));
  const people = running.length ? [...workers.values()] : [...rows.values()].map(row => row.run);
  const waiting = running.filter(run=>run.phase==='queued').length;
  const first = people.find(run=>run.phase!=='queued') ?? people[0], action = currentAction(first);
  const independent = group && new Set(people.map(run=>run.chainRootId)).size > 1;
  const names = people.map(run=>person(run).name);
  const headline = independent ? names.slice(0,2).join('、') + (names.length>2 ? `等 ${names.length} 位` : '') :
    person(first).name + (people.length>1 && first.phase!=='compacting' ? `等 ${people.length} 位` : '');
  const stopLabel = run => `停止${person(run).name}的当前工作和相关接力`;
  const status = !running.length ? '等你处理' : first.phase === 'compacting' ? phaseLabels.compacting
    : retryLabel(first.retry) || action || (first.steeringApplied && !first.text && '你的补充已带入本轮') || phaseLabels[first.phase] || '正在处理…';
  return <div className={live ? 'live-activity' : 'live-activity leaving'} inert={!live || undefined}
    onAnimationEnd={event => {
      if (!live && event.target === event.currentTarget && event.animationName === 'activity-out') {
        previous.current = [];
        setHidden(true);
      }
    }}>
    <button ref={trigger} type="button" className="activity-trigger" aria-expanded={peek} aria-controls="live-activity-panel"
      onClick={() => peek ? close() : setPeek(true)}>
      <span className="activity-avatars" aria-hidden="true">{people.slice(0, 3).map(run =>
        <Avatar key={run.runId} {...person(run)} size={20} />)}</span>
      <i className="breathing-dot" />
      <span className="activity-label" title={names.join('、')}>{headline} {independent && running.length ? '工作中' : status}{waiting > 0 && waiting < running.length && ` · ${waiting} 项排队中`}</span>
      <time>{elapsed(first)}</time>
    </button>
    {running.length > 0 && (independent ?
      <button type="button" className="quiet-button activity-stop" aria-label="选择要停止的员工"
        aria-expanded={peek} aria-controls="live-activity-panel"
        onClick={() => { setFocus(null); setPeek(true); }}><Icon name="stop" size={14} />停止…</button> :
      <button type="button" className="quiet-button activity-stop" title={stopLabel(first)}
        onClick={() => onChain(first.runId,'stop')}><Icon name="stop" size={14} />停止</button>)}
    <div ref={panel} id="live-activity-panel" className="activity-peek" role="region" aria-label="实时工作状态"
      aria-hidden={!peek} inert={!peek || undefined}>
      <div className="activity-body" ref={output} onScroll={({currentTarget:el}) => {
        if (focusedRun) pausedOutput.current = el.scrollHeight - el.clientHeight - el.scrollTop > 1 ? focusedRun.runId : null;
      }}>{[...rows].map(([key, { run, card }]) => {
        const selected = focused === key, folded = Boolean(focused && !selected);
        const employee = person(run);
        const { summary, output: text } = activityText(run, card);
        return <div key={key} className="activity-slot" aria-hidden={folded} inert={folded || undefined}>
          <div className="activity-inner">
            <div className="activity-row">
              <button className="activity-person" aria-expanded={selected} onClick={() => setFocus(selected ? null : key)}>
                <span className="activity-avatar" data-waiting={Boolean(card)}><Avatar {...employee} size={28}/><i /></span>
                <span className="activity-copy"><strong>{employee.name}</strong><span>{summary}</span></span>
                {!card && <time>{elapsed(run)}</time>}
                {group && <Icon name="chevron" size={14}/>}
              </button>
              {card ? <button className="activity-handle" onClick={() => { close(); onHandle(card); }}>去处理</button>
                : independent ? <button className="activity-stop" aria-label={stopLabel(run)}
                  onClick={() => onChain(run.runId,'stop')}>停止</button>
                : !group && <button className="activity-stop" onClick={() => onChain(run.runId,'stop')}>停止</button>}
            </div>
            <div className="activity-detail" aria-hidden={!selected} inert={!selected || undefined}>
              <div className="activity-inner">
                <div className="activity-output">{text}</div>
                {peek && selected && Object.entries(run.tools ?? {}).map(([callId,tool]) => tool.jobId &&
                  <CommandJob key={tool.jobId} roomId={run.roomId} runId={run.runId} callId={callId} jobId={tool.jobId}/>)}
                {group && !card && <div className="activity-actions">
                  {run.chain && !run.chain.paused &&
                    <button onClick={() => onChain(run.runId,'pause')}>本步后暂停</button>}
                  {run.chain && !independent && <button onClick={() => onChain(run.runId,'stop')}>终止整条接力</button>}
                  <button className="activity-stop" aria-label={`停止${employee.name}的工作`} onClick={() => onStop([run])}>仅停该员工</button>
                </div>}
              </div>
            </div>
          </div>
        </div>;
      })}</div>
    </div>
  </div>;
}
