import { taskKeywords } from '../../../packages/shared/template-match.js';
import { rankedMatches, settingsSections } from '../settings-search.js';

export const modules = ['消息', '团队', '联结'];
export const modifier = /Mac/.test(globalThis.navigator?.platform) ? '⌘' : 'Ctrl+';

export function shortcut(event) {
  if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey || !(event.metaKey || event.ctrlKey)) return;
  const key = event.key.toLowerCase();
  if (key === 'k') return 'palette';
  if (event.target?.isContentEditable || event.target?.closest?.('input,textarea,select,[role="textbox"]')) return;
  return ({ f: 'search', '\\': 'panel', ',': 'settings', arrowup: 'previous', arrowdown: 'next' })[key]
    ?? (/^[1-3]$/.test(key) ? modules[Number(key) - 1] : undefined);
}

export function commandList(rooms, { openRoom, openModal, navigate, project, templates = [], openTemplate }) {
  const settings = initialSection => () => openModal({ type: 'settings', initialSection });
  return [
    { id: 'new', label: '新建员工', icon: 'plus', run: () => openModal({ type: 'employee' }) },
    { id: 'project', label: '新建项目群', icon: 'team', run: () => openModal({ type: 'project-new' }) },
    { id: 'settings', label: '打开设置', icon: 'settings', hint: modifier + ',', run: settings() },
    { id: 'switch', label: '切换公司空间', icon: 'folder', run: settings('公司与迁移') },
    ...(project?.status==='active' && !project.joinedLinkId ? [{
      id:'permissions:'+project.id, label:'群权限', group:project.name, icon:'settings', keywords:project.name+' 项目设置',
      run:()=>openModal({type:'project-settings'}),
    }] : []),
    ...settingsSections.map(({ label, display, icon, keywords }) => ({
      id: 'settings:' + label, label: '打开' + (display ?? label), display: display ?? label, icon, keywords, group: '设置', run: settings(label),
    })),
    ...modules.map((label, index) => ({
      id: 'nav:' + label, label, icon: ['message','team','link'][index], hint: modifier + (index + 1), run: () => navigate(label),
    })),
    ...templates.map(template=>({
      id:'template:'+template.key, label:template.name, group:'岗位模板', icon:'team', reason:template.role,
      keywords:taskKeywords(template), run:()=>openTemplate(template),
    })),
    ...rooms.map(({ key, selection, entity, subtitle }) => ({
      id: key, label: entity.name, group: selection.employeeId ? '员工' : selection.projectId ? '群聊' : '伙伴',
      icon: selection.projectId ? 'team' : 'message', reason:subtitle, keywords: selection.employeeId ? [subtitle,taskKeywords(entity)].join(' ') : subtitle, run: () => openRoom(selection),
    })),
  ];
}

export function searchCommands(commands, query, recent) {
  return rankedMatches(commands, query, recent);
}

export function adjacentRoom(rooms, pinned, current, direction) {
  const available = new Map(rooms.map(room => [room.key, room.selection]));
  const order = [...new Set([...pinned, ...available.keys()])].filter(key => available.has(key));
  const index = order.indexOf(current);
  const key = order[(index + direction + order.length) % order.length];
  return available.get(key);
}
