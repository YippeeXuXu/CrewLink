export const profileEntry = { label: '个人资料', icon: 'edit', keywords: '头像 称呼 编辑资料' };

export const settingsSections = [
  { label: '模型与用量', icon: 'chart', keywords: '模型与引擎 用量统计 Token 字数额度 消耗 每日活跃 热力图 用量分布 默认模型 思考强度 回答深度 快速 均衡 深度 供应商 添加平台 API Key' },
  { label: '通用与更新', icon: 'settings', keywords: '通用与关于 快捷键 插话 立即引导 排队 待发 停止 群权限 通知 后台消息提醒 主题 外观 浅色 暗色 深色 跟随系统 默认工作目录 默认项目文件夹 工作区 项目文件夹 版本 应用更新 检查更新 增量更新 热更新' },
  { label: '外部协作', icon: 'link', keywords: '默认角色 邀请 共享历史消息 团队站点' },
];

export const advancedSections = [
  { label: 'MCP 与工具权限', icon: 'plug', keywords: '高级设置 单次授权 导入配置 工具权限' },
  { label: '运行与操作记录', icon: 'activity', keywords: '运行与审计 智能把关 平台详情 接入方式 协议 润色提问 故障恢复 内置版本 回退 回滚 离线搜索 离线向量 索引 本地模型 副手模型 辅助起草 会话压缩 自动压缩 压缩模型 上下文 轻量压缩 AI 压缩 目标占用 优化提示词 提示词优化模型 改写规则 审批模型 自动代审 裁判模型 轻量模式 主进程 内存 磁盘 持续授权 运行记录 日志 诊断' },
  { label: '公司与迁移', icon: 'folder', keywords: '数据库 存储占用 公司资料 公司简介 公司名称 公司背景 公司空间 切换公司空间 换机 加密备份 恢复 新建空间' },
  { label: '手机伴侣', icon: 'phone', keywords: '手机配对 二维码' },
  { label: '网络与更新源', icon: 'share', keywords: '网络 设备排查 名片编号 设备指纹 节点 ID 代理 自定义中继 域名 服务器 更新源' },
];

export const officeSections = [
  { page: '工作台', id: 'schedules', label: '定时任务', icon: 'clock', keywords: '计划任务 自动化 日报 周报 定时提醒 cron schedule' },
  { page: '工作台', id: 'memory', label: '记忆知识库', icon: 'memory', keywords: '个人偏好 公司常识 默认沟通与表达规则 项目背景 项目记忆 自动记忆 自动记事 立即整理近期会话 永久规则 纠偏建议 召回' },
  { page: '工作台', id: 'meeting', label: '会议与语音', icon: 'waveform', keywords: '会议纪要格式 纪要模板 字幕 会议转写 语音转文字方式 本机离线 云端高清 转写引擎 云端高精度 ASR Whisper 语音识别 高精度 声纹 SenseVoice' },
  { page: '团队', id: 'skills', label: '技能', icon: 'skill', keywords: '技能库 安装 导入技能 新建技能 同步本机技能 启用 编辑正文 恢复默认' },
  { page: '团队', id: 'exchange', label: '模板分享', icon: 'share', keywords: '模板导入 导出模板' },
];

const sections = [...settingsSections, ...advancedSections];
export const allSettings = [profileEntry, ...sections];
export function resolveSetting(label) {
  const aliases = new Map([['运行与审计','运行与操作记录'], ['profile','个人资料'], ['通用与关于','通用与更新'], ['模型与引擎','模型与用量'], ['用量统计','模型与用量']]);
  if (label === '高级设置') return advancedSections[0].label;
  return aliases.get(label) ?? allSettings.find(item => item.label === label)?.label ?? settingsSections[0].label;
}

const words = query => query.trim().toLowerCase().split(/\s+/);

export function rankedMatches(items, query, recent = []) {
  const terms = words(query), phrase = terms.join(' ');
  const matches = [];
  for (const item of items) {
    const labels = [item.label, item.display].filter(Boolean).map(label => label.toLowerCase());
    const text = [...labels, item.group ?? (item.id ? '操作' : ''), item.keywords].join(' ').toLowerCase();
    if (!terms.every(term => text.includes(term))) continue;
    const rank = labels.includes(phrase) ? 0 : labels.some(label => label.startsWith(phrase)) ? 1 : 2;
    const index = recent.indexOf(item.id);
    matches.push({ item, rank, order: index < 0 ? recent.length : index });
  }
  return matches.sort((a, b) => a.rank - b.rank || a.order - b.order).map(match => match.item);
}

export const searchSettings = query => rankedMatches(query.trim() ? allSettings : sections, query);

// Navigation labels and aliases resolve to the same stable content targets.
const targets = {
  '用量统计':'usage', '用量':'usage', '自动记忆':'auto-memory', '自动记事':'auto-memory', '立即整理近期会话':'auto-memory',
  '润色提问':'prompt-optimizer', '优化提示词':'prompt-optimizer', '提示词优化':'prompt-optimizer', '提示词':'prompt-optimizer', '提示词优化模型':'prompt-optimizer', '改写规则':'prompt-optimizer',
  '压缩':'compaction', '会话压缩':'compaction', '自动压缩':'compaction', '压缩模型':'compaction', '上下文':'compaction', '目标占用':'compaction', '轻量压缩':'compaction',
  '插话':'chat-help','立即引导':'chat-help','排队':'chat-help','待发':'chat-help','停止':'chat-help','群权限':'group-permissions',
  '代理':'network', '网络':'network', '深色':'theme', '外观':'theme', '主题':'theme', '版本':'version',
  '更新':'version', '应用更新':'version', '检查更新':'version', '更新源':'update-source', '增量更新':'version', '热更新':'version', '回退':'recovery', '回滚':'recovery', '故障恢复':'recovery', '内置版本':'recovery',
  '持续授权':'grants', '运行记录':'audit', '日志':'audit', '诊断':'audit',
  '智能把关':'review', '自动代审':'review', '裁判模型':'review', '审批模型':'review', '热力图':'activity', '每日活跃':'activity',
  '语音转文字方式':'transcription', '转写引擎':'transcription', '云端高清':'transcription', '本机离线':'transcription', '转写':'transcription', '云端':'transcription', 'asr':'transcription', 'whisper':'transcription',
  '副手模型':'helpers', '副手':'helpers', '纪要':'minutes', '会议纪要格式':'minutes', '语音':'speech', '语音识别':'speech', '向量':'embedding', '索引':'embedding',
  '平台详情':'platform-details', '接入方式':'platform-details', '协议':'platform-details',
  '设备指纹':'device', '名片编号':'device', '节点':'device', '设备排查':'device', '离线向量':'embedding', '离线搜索':'embedding',
  '回答深度':'depth', '思考强度':'depth', 'token':'usage', '字数额度':'usage', '添加平台':'provider', '工作区':'directory', '项目文件夹':'directory',
  '头像':'profile', '切换公司空间':'spaces', 'api key':'provider',
};
export function settingTarget(query) {
  const terms = words(query);
  return targets[terms.join(' ')] ?? terms.map(word => targets[word]).find(Boolean);
}
export function highlightSetting(body, query) {
  const terms = words(query), term = terms.join(' ');
  const id = settingTarget(query);
  let target, timer, observer;
  function locate() {
    const find = selector => [...body.querySelectorAll(selector)].find(el => terms.every(word => el.textContent.toLowerCase().includes(word)));
    const heading = body.querySelector?.('h3[data-setting-id]');
    const section = allSettings.find(item=>item.label===heading?.dataset.settingId);
    const titleMatch = section && [section.label,section.display].some(label=>label?.toLowerCase()===term);
    if (id && section) target = body.querySelector(`[data-setting-id="${id}"]`);
    else if (titleMatch) target = heading;
    else target = find('.setting-row, .field, .switch-row, .account-summary, .profile-row, .settings-about')
      ?? find('summary, h4, .settings-body button, .settings-body > p');
    if (!target && section && !id) target = heading;
    if (!target) return false;
    const details = target.closest('details');
    if (details) details.open = true;
    target.classList.add('settings-match');
    target.scrollIntoView({block:'nearest'});
    return true;
  }
  function clear() {
    observer?.disconnect();
    target?.classList.remove('settings-match');
    clearTimeout(timer);
  }
  // Operations and other settings fetch rows after the tab has mounted.
  if (!locate()) {
    observer = new MutationObserver(() => {
      if (locate()) { observer.disconnect(); clearTimeout(timer); timer = setTimeout(clear, 1000); }
    });
    observer.observe(body, {childList:true, subtree:true});
    timer = setTimeout(clear, 5000);
  } else timer = setTimeout(clear, 1000);
  return clear;
}
