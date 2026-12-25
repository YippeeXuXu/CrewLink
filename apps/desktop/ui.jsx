import { CHAT_LIMITS } from '../../packages/shared/collaboration-limits.js';
import { cloneElement, isValidElement, useLayoutEffect, useId, useRef, useState } from 'react';
import { InfoTip } from './components/InfoTip.jsx';
export { default as Avatar } from './components/PixelAvatar.jsx';
export function Toast({ children, onUndo, onClose, className = '' }) {
  return <div className={`ui-toast ${className}`.trim()} role="status">
    <span>{children}</span>
    {onUndo && <button type="button" onClick={onUndo}>撤销</button>}
    {onClose && <button type="button" aria-label="关闭提示" onClick={onClose}><Icon name="close" size={16} /></button>}
  </div>;
}
export function PageHeader({ title, tabs, actionsRef, children }) {
  return <header className="page-header">
    <div className="page-title"><h1>{title}</h1>{tabs}</div>
    <div className="header-actions" ref={actionsRef}>{children}</div>
  </header>;
}
export function Icon({ name, size = 20 }) {
  const paths = {
    optimize: 'M12 3c0 5-3 8-8 8 5 0 8 3 8 8 0-5 3-8 8-8-5 0-8-3-8-8ZM19 2v5m-2.5-2.5h5M5 16v6m-3-3h6',
    slash: 'M16 3 8 21',
    waveform: 'M3 10v4M7 6v12M12 3v18M17 7v10M21 10v4',
    clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 6v6l4 2',
    mic: 'M9 5a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0ZM5 10v1a7 7 0 0 0 14 0v-1M12 18v4M9 22h6',
    phone: 'M7 2h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2ZM10 18h4',
    share: 'M12 15V3m-5 5 5-5 5 5M5 11H3v10h18V11h-2',
    apps: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z', edit: 'm15 4 5 5M4 20l5-1L21 7a2 2 0 0 0-5-5L4 14Z', gear: 'M9 3h6l1 3 3 1 2 5-2 5-3 1-1 3H9l-1-3-3-1-2-5 2-5 3-1ZM16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0', skill: 'm13 2-9 12h7l-1 8 10-13h-7Z', plug: 'M8 2v5M16 2v5M6 7h12v4a6 6 0 0 1-12 0ZM12 17v5', chart: 'M4 3v18h17M8 16v-5M13 16V6M18 16V9', paperclip: 'm9 12 6-6a3 3 0 0 1 4 4l-9 9a5 5 0 0 1-7-7L13 2M8 13l7-7', quote: 'M4 6h6v7H5c0 3 2 4 4 4M14 6h6v7h-5c0 3 2 4 4 4', activity: 'M3 12h4l3-8 4 16 3-8h4', image: 'M3 3h18v18H3ZM3 17l6-6 4 4 3-3 5 5M8 7h.01', pin: 'm8 3 8 0-1 6 4 4H5l4-4-1-6ZM12 13v8', message: 'M4 4h16v12H9l-5 4V4Z', team: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M17 4a4 4 0 0 1 0 8M22 21v-2a4 4 0 0 0-3-3.87M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z', link: 'M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-2 2M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l2-2', settings: 'M4 7h16M4 17h16M8 4v6M16 14v6', panel: 'M3 4h18v16H3V4ZM15 4v16', close: 'm6 6 12 12M18 6 6 18', file: 'M14 2H5v20h14V7l-5-5ZM14 2v6h5M8 13h8M8 17h6', send: 'm5 12 7-7 7 7M12 5v15', plus: 'M12 4v16M4 12h16', search: 'M21 21l-5-5M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0', folder: 'M3 6h7l2 3h9v11H3V6Z', stop: 'M6 6h12v12H6Z', copy: 'M9 9h12v12H9ZM15 5V3H3v12h2', memory: 'M6 3h14v18H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM4 18a2 2 0 0 1 2-2h14M10 3v9l3-2 3 2V3', chevron: 'm9 5 7 7-7 7', check: 'm5 12 4 4L19 6' };
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}
export function Modal({ title, onClose, children, wide = false, drawer = false }) {
  const ref = useRef();
  useLayoutEffect(() => {
    const dialog = ref.current, previous = document.activeElement;
    dialog.dataset.nested = String(Boolean(document.querySelector('dialog[open]')));
    dialog.showModal();
    (dialog.querySelector('[data-initial-focus]') ?? dialog).focus({ preventScroll: true });
    return () => {
      dialog.close();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  return <dialog ref={ref} tabIndex={-1} className={`modal ${wide ? 'wide-modal settings-modal' : ''} ${drawer ? 'drawer' : ''}`}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); onClose(event); }}
    onClick={event => {
      if (event.target !== event.currentTarget) return;
      const rect = event.currentTarget.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
        event.stopPropagation();
        onClose(event);
      }
    }} aria-label={title}>
    <header className="modal-head modal-header"><h2>{title}</h2><button type="button" className="icon-button" aria-label={`关闭${title}`} onClick={onClose}><Icon name="close" /></button></header>{isValidElement(children) && children.type === Form ? cloneElement(children, { modal: true }) : <div className="modal-body modal-content">{children}</div>}
  </dialog>;
}
export function Form({ danger = false, submit, children, label = '保存', className = '', onCancel, modal = false, disabled = false, locked = false, inline = false, footerStart, footerClassName = '' }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  return <form className={`form ${modal ? 'modal-form' : ''} ${inline ? 'inline-form' : ''} ${className}`} onSubmit={async e => { e.preventDefault(); if (busy || locked || disabled) return; setBusy(true); setError(''); try { await submit(new FormData(e.currentTarget, e.nativeEvent?.submitter)); } catch (e) { setError(errorText(e)); } finally { setBusy(false); } }}>
    {modal ? <div className="modal-body"><fieldset disabled={busy || locked} className="modal-fieldset">{children}</fieldset></div> : <fieldset disabled={busy || locked}>{children}</fieldset>}<div className={`form-footer modal-foot ${footerClassName}`}>{footerStart ?? <span role="alert" className="error">{error}</span>}{onCancel && <button data-initial-focus={danger || undefined} className="secondary-button" type="button" onClick={onCancel}>取消</button>}<button className={danger ? 'primary-button danger-button' : 'primary-button'} type="submit" disabled={busy || locked || disabled}>{busy ? '正在保存…' : label}</button></div>{footerStart && error && <p role="alert" className="error">{error}</p>}
  </form>;
}
export function Field({ label, hint, children, row = false, settingId, ...props }) {
  const id = useId();
  const labelNode = hint
    ? <div className="field-label-row"><label htmlFor={id}>{label}</label><InfoTip label={`${typeof label === 'string' ? label : '字段'}说明`} text={hint} /></div>
    : <label htmlFor={id}>{label}</label>;
  return <div className={row ? "field setting-row" : "field"} data-setting-id={settingId}>{labelNode}{children ? (isValidElement(children) ? cloneElement(children, { id, ...(typeof children.type === 'string' ? { 'aria-label': typeof label === 'string' ? label : undefined } : { label: typeof label === 'string' ? label : undefined }) }) : children) : <input id={id} {...props} />}</div>;
}
export const toolLabel = name => ({ read_project_files:'批量读取项目文件',search_project_files:'检索项目文件',edit_project_file:'局部修改项目文件',list_project_files: '查看项目文件', read_project_file: '读取项目文件', create_deliverable: '生成交付文档', write_project_file: '修改项目文件', read_chat_attachment: '查看聊天附件', ask_user_choice: '询问你的选择', sensitive_read: '读取项目资料', file_delivery: '写入交付文档', external_tool: '使用外部工具', cross_endpoint_elevation: '跨端授权' })[name] ?? '工具操作';
export function errorText(error) {
  const code = String(error?.message ?? error);
  const known = {
    'update/busy':'还有任务在处理，请完成后再重启。',
    'update/unavailable':'当前应用无法检查更新，请使用完整安装包升级。',
    'link/invalid-code':'请粘贴完整、有效的邀请码。',
    'link/invalid-employees':'所选员工已变化，请重新选择在职员工。',
    'link/invite-unavailable':'邀请已失效，请向发起人确认。',
    'auth/chat-denied':'当前连接不能发言，请检查权限和在线状态。',
    'auth/employee-invocation-denied':'当前连接不能安排该员工。',
    'partner/denied':'成员或权限已变更，请重新核对。',
    'partner/timeout':'连接超时，请确认发起人在线。',
    'partner/unavailable':'无法建立连接，请检查网络和邀请状态。',
    'attachment/not-regular': '仅支持添加普通文件，无法添加设备或其他特殊文件。',
    'attachment/directory': '暂不支持直接添加文件夹，请先压缩或选择其中的文件。',
    'attachment/missing': '文件不存在或已移动，请重新复制文件。',
    'attachment/access-denied': '没有权限读取文件，请检查访问权限或另存到本机后再添加。',
    'attachment/unsafe-name': '附件名称无效，请重命名后再添加。',
    'attachment/clipboard-invalid': '无法识别剪贴板中的文件，请重新复制或拖入文件。',
    'attachment/clipboard-unavailable': '无法读取剪贴板，请重新复制或拖入文件。',
    'attachment/import-failed': '无法添加附件，请检查文件是否可读及本机剩余空间。',
    'file/io-failed': '文件读取或保存失败，请检查文件权限和本机剩余空间。',
    'file/io-outcome-unknown': '文件处理超时或中断，请检查后重试。',
    'knowledge/changed':'这条记忆已变化，请取消后重新编辑。',
    'knowledge/invalid-entry':'请检查记忆内容和适用范围，自动记忆中不能写入密码或密钥。',
    'knowledge/entry-unavailable':'这条记忆已不可用，请刷新后重试。',
    'knowledge/suggestion-unavailable':'这条建议已变化，请刷新后重试。',
    'knowledge/project-unavailable':'项目已变更，请重新选择项目。',
    'provider/default-model-required':'模型已不可用，请在「模型与用量」中重新选择。',
    'meeting/invalid-settings':'请检查转写地址、模型和语言。地址需使用 HTTPS 或本机回环，不能含凭据、查询参数或片段。',
    'meeting/invalid-key':'请检查 API Key，确认密钥只填在密钥栏且不含空格或换行。',
    'meeting/key-storage':'系统安全存储不可用，未能保存转写密钥。',
    'setup/invalid-arguments':'设置不符合要求，请检查填写内容。',
    'auth/context-revoked':'资料可见范围已变化，请刷新后重试。',
    'run/replay-blocked':'这项任务已经继续或结束，请查看最新回复。',
    'file/project-directory-changed':'项目目录已变化，请核对新目录后重新交办。',
    'attachment/content-changed':'原附件已变化，请核对后重新添加。',
    'knowledge/busy':'这位员工正在整理上下文，请稍后再试。',
    'knowledge/invalid-summary':'模型未返回有效的阶段摘要，原记录和上次摘要保留。',
    'knowledge/no-history':'暂无可整理的原始记录。',
    'knowledge/core-window':'模型窗口不足，无法完整放入工作说明、默认沟通规则和项目规则。请改用窗口更大的模型或精简这些内容。',
    'knowledge/summary-window':'压缩模型的窗口不足，请选择窗口更大的模型。',
    'knowledge/compression-failed':'整理未完成，请检查压缩模型的连接。原记录和上次摘要保留。',
    'employee/batch-changed':'员工配置已变化，无法撤销这次修改。',
    'provider/account-unavailable':'模型已不可用，请重新选择。',
    'skill/synced-readonly':'本机同步技能的名称、简介和正文由源文件管理，请修改源文件后重新同步。',
    'schedule/invalid':'请检查标题、任务内容、时区和五段式 Cron 表达式。',
    'schedule/target':'请重新选择在职员工或项目群中的协调员。',
    'schedule/busy':'任务正在运行，请稍后再试。',
    'schedule/not-found':'任务已删除。',
    'schedule/retry-unavailable':'运行记录已变化，请刷新后重试。',
    'delivery/unverified-original':'旧记录缺少可核对的文件版本，请重新选择原件。',
    'template/sync-conflict':'员工资料已变动，请重新预览后同步。',
    'delivery/original-changed':'原件已移动或内容有变化，请核对文件版本。',
    'delivery/file-unavailable':'文件已变化、授权已失效或本次会话已结束，请重新确认文件。',
    'delivery/not-found':'找不到指定的交付版本，请刷新后重新选择。',
    'attachment/vision-unsupported':'当前模型不支持读取图片，请改用支持看图的模型。',
    'attachment/vision-limit':'单次看图合计不超过 50 MB，请分批发送。','attachment/vision-format':'看图仅支持 PNG、JPEG 和 WebP，请检查图片格式。','attachment/vision-changed':'员工或模型已变化，请核对后重新添加图片。','run/light-limit':'独立复核名额已满，请稍后再试。', 'auth/file-access-denied':'当前员工没有这项文件权限。','file/protected-path':'该文件受保护，无法读取或修改。', 'attachment/too-many': `每条消息最多添加 ${CHAT_LIMITS.attachments} 个附件。`, 'attachment/too-large': '单个附件不能超过 50 MB。', 'file/quota-exceeded': '单个附件不能超过 50 MB。', 'attachment/invalid-image': '剪贴板图片无效或为空。', 'attachment/unsupported-type': '仅支持 PNG、JPEG、WEBP 或 GIF 图片。', 'run/employee-busy': '该员工正在回复中，请稍候、先停止或 @ 其他成员。', 'interaction/not-pending': '这道问题已结束，请查看员工的最新回复。', 'interaction/invalid-response': '请选择有效选项，或填写自定义回答。', 'approval/already-decided': '此操作已经处理。', 'mcp/invalid': '配置格式不正确，请检查 JSON、URL 或字段内容。', 'mcp/missing-field': '请填写必填配置。', 'mcp/config-too-large': '配置过大，请拆分后导入。', 'preview/unavailable': '浏览器仅供界面预览，请在桌面端完成此操作。', 'provider/key-required': '请先保存 API Key。', 'provider/request-failed': '模型连接失败，请检查密钥、服务地址和模型。', 'project/archived': '群聊已解散，无法继续写入。', 'file/project-unavailable': '群聊已解散或目录不可用。', 'file/unsafe-path': '目录含符号链接或路径不可访问，请更换本机目录。', 'file/open-failed': '无法打开，请检查文件位置，或选择其他应用或另存为。', 'auth/room-access-denied': '员工不在项目中，或群聊已解散。', 'employee/unavailable': '员工不可用，请选择其他员工。', 'ipc/invalid-payload': '填写内容不符合要求，请检查后重试。', 'run/not-active': '本次回复已经结束。', 'desktop/operation-failed': '操作未完成，请检查填写内容、本机目录或系统密钥存储。' };
  return Object.entries(known).find(([key]) => code.includes(key))?.[1] ?? '操作未完成，请稍后重试。';
}

export function PlatformIcon({ name }) {
  const artwork = {
    '飞书': <><path fill="#00D6B9" d="M3 7.5 12 11l6.5-7.5h9L17 17.5 10 16Z"/><path fill="#3370FF" d="m3 7.5 7 8.5 7 1.5 10.5-5.5-6 13-9 3L5 17Z"/><path fill="#65B8FF" d="m10 16 7 1.5 10.5-5.5-9 10-6 6Z"/></>,
    '钉钉': <><rect width="32" height="32" rx="8" fill="#0089FF"/><path fill="#fff" d="M7 7.5 26 11l-9 4 6 1-7.5 10 1-7-6 1 2-4-5-2 7-1.5-6-2Z"/></>,
    Telegram: <><circle cx="16" cy="16" r="16" fill="#2AABEE"/><path fill="#fff" d="M6.5 15.2 25 8c.8-.3 1.3.2 1 1.4l-3.1 14.5c-.2 1-1 1.2-1.8.6l-4.7-3.5-2.4 2.3c-.3.3-.5.5-1 .5l.4-5.1 9.3-8.4c.4-.4-.1-.6-.6-.3L10.6 17l-4.7-1.5c-1-.3-1-.9.6-1.5Z"/><path fill="#C8E8F8" d="m13 23.8.4-5.1 3 2.3-2.4 2.3c-.3.3-.5.5-1 .5Z"/></>,
  };
  return <span className={`platform-icon platform-${name}`}><svg width="32" height="32" viewBox="0 0 32 32" aria-hidden="true">{artwork[name]}</svg></span>;
}
