export const settingsSections = [
  { label: '个人资料', icon: 'edit', keywords: '头像 称呼 编辑资料' },
  { label: '模型与引擎', icon: 'settings', keywords: '默认模型 思考强度 供应商 API Key 副手模型 辅助起草 会话压缩 自动压缩 压缩模型 上下文 轻量压缩 AI 压缩 目标占用 优化提示词 提示词优化模型 改写规则' },
  { label: '定时任务', icon: 'clock', keywords: '计划任务 自动化 日报 周报 定时提醒 cron schedule' },
  { label: '技能', icon: 'skill', keywords: '技能库 安装 导入技能 新建技能 同步本机技能 启用 编辑正文 恢复默认' },
  { label: '会议与语音', icon: 'waveform', keywords: '会议纪要格式 纪要模板 字幕 会议转写 转写引擎 云端高精度 ASR Whisper 语音识别 高精度 声纹 SenseVoice' },
  { label: '记忆知识库', icon: 'memory', keywords: '个人偏好 公司常识 默认沟通与表达规则 项目背景 项目记忆 自动记忆 自动记事 立即整理近期会话 永久规则 纠偏建议 离线向量 索引 本地模型 召回' },
  { label: 'MCP 与工具权限', icon: 'plug', keywords: '单次授权 导入配置 工具权限' },
  { label: '用量统计', icon: 'chart', keywords: 'Token 消耗 每日活跃 热力图 用量分布' },
  { label: '通用与关于', icon: 'gear', keywords: '插话 立即引导 排队 待发 停止 群权限 通知 后台消息提醒 主题 外观 浅色 暗色 深色 跟随系统 默认工作目录 网络 代理 中继 域名 服务器 版本 应用更新 检查更新 更新源 增量更新 热更新 回退 回滚' },
  { label: '模板分享', icon: 'share', keywords: '模板导入 导出模板' },
  { label: '运行与审计', icon: 'activity', keywords: '审批模型 自动代审 裁判模型 轻量模式 主进程 内存 磁盘 持续授权 运行记录 日志 诊断', advanced: true },
  { label: '公司与迁移', icon: 'folder', keywords: '数据库 存储占用 公司资料 公司简介 公司名称 公司背景 公司空间 切换公司空间 换机 加密备份 恢复 新建空间', advanced: true },
  { label: '手机伴侣', icon: 'phone', keywords: '手机配对 二维码', advanced: true },
];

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

export const searchSettings = query => rankedMatches(settingsSections, query);

// Navigation labels and aliases resolve to the same stable content targets.
const targets = {
  '自动记忆':'auto-memory', '自动记事':'auto-memory', '立即整理近期会话':'auto-memory',
  '优化提示词':'prompt-optimizer', '提示词优化':'prompt-optimizer', '提示词':'prompt-optimizer', '提示词优化模型':'prompt-optimizer', '改写规则':'prompt-optimizer',
  '压缩':'compaction', '会话压缩':'compaction', '自动压缩':'compaction', '压缩模型':'compaction', '上下文':'compaction', '目标占用':'compaction', '轻量压缩':'compaction',
  '插话':'chat-help','立即引导':'chat-help','排队':'chat-help','待发':'chat-help','停止':'chat-help','群权限':'group-permissions',
  '代理':'network', '网络':'network', '深色':'theme', '外观':'theme', '主题':'theme', '版本':'version',
  '更新':'version', '应用更新':'version', '检查更新':'version', '更新源':'update-source', '增量更新':'version', '热更新':'version', '回退':'version', '回滚':'version',
  '持续授权':'grants', '运行记录':'audit', '日志':'audit', '诊断':'audit',
  '自动代审':'review', '裁判模型':'review', '审批模型':'review', '热力图':'activity', '每日活跃':'activity',
  '转写':'transcription', '云端':'transcription', 'asr':'transcription', 'whisper':'transcription',
  '副手模型':'helpers', '副手':'helpers', '纪要':'minutes', '会议纪要格式':'minutes', '语音':'speech', '语音识别':'speech', '向量':'embedding', '索引':'embedding',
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
    const section = settingsSections.find(item=>item.label===heading?.dataset.settingId);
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
