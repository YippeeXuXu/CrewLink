export const FILE_ACTIONS = Object.freeze({
  create_local_directory:'新建文件夹', move_local_file:'移动或重命名', copy_local_file:'复制', delete_local_file:'删除',
});
export const LOCAL_TOOL_LABELS = Object.freeze({
  crewlink_update_mcp:'启停外部工具',
  delegate_work:'委派工作', ask_back:'向派出人核实', answer_work:'答复同事', cancel_work:'取消委派',
  read_local_files:'批量读取本机文件', search_local_files:'检索本机文件', edit_local_file:'局部修改本机文件',
  read_project_files:'批量读取项目文件', search_project_files:'检索项目文件', edit_project_file:'局部修改项目文件',
  ...FILE_ACTIONS, read_local_file:'读取本机文件', list_local_directory:'查看本机目录', write_local_file:'写入本机文件',
  local_write:'写入本机文件', local_list:'查看本机目录', local_manage:'整理文件', local_delete:'删除文件', local_command:'执行本机命令',
});

// The tool can return a business decision even when its transport succeeded.
export function toolOutcome({ isError, result, outcome }) {
  if (isError) return 'failed';
  const status = result?.details?.status;
  if (['running','failed','stopped','unknown'].includes(status)) return status;
  if (status === 'created_not_started') return 'partial';
  if (status === 'denied' || status === 'declined') return 'denied';
  return outcome ?? 'succeeded';
}

export function toolStatusLabel(entry) {
  if (entry.type === 'tool_start') return '正在执行';
  if (entry.toolName === 'run_shell' && toolOutcome(entry) === 'failed') return '失败';
  return { running:'后台运行', stopped:'已停止', unknown:'结果待核实', partial: '首单已发出，员工尚未启动', denied: '已拒绝', failed: '未完成', succeeded: '已完成' }[toolOutcome(entry)] ?? '待核对';
}

// Bootstrap snapshots and live events expose the same small, displayable facts.
export function liveTool(event) {
  const {toolName:name, fileName} = event;
  const {jobId,count,truncated} = event.result?.details ?? {};
  const search = ['search_local_files','search_project_files','web_search'].includes(name);
  return {name,status:toolStatusLabel(event), ...(jobId && {jobId}), ...(fileName && {fileName}),
    ...(search && toolOutcome(event)==='succeeded' && Number.isSafeInteger(count) && count>=0 && {count,truncated:Boolean(truncated)})};
}

// Text preceding a tool call describes work in progress, not the final reply.
export function toolTurnTrace(run) {
  return { progressText: run.text, thinking: [run.thinking, run.text].filter(Boolean).join('\n'), text: '' };
}

// Render only structured retry progress, never raw provider or tool diagnostics.
export function retryLabel(retry) {
  if (!Number.isSafeInteger(retry?.current) || !Number.isSafeInteger(retry.limit) ||
      retry.current < 1 || retry.current > retry.limit || retry.limit > 5) return '';
  return (retry.timeout ? '连接超时' : '连接中断') + '，正在重试 (' + retry.current + '/' + retry.limit + ')…';
}

// Bootstrap snapshots and live updates must roll back the same failed preview.
// Keep earlier tool progress and any already completed continuation prefix.
export function activityUpdate(run, event) {
  const patch = {phase:event.phase, employeeId:event.employeeId, employeeName:event.employeeName};
  if (typeof event.steeringApplied === 'boolean') patch.steeringApplied=event.steeringApplied;
  if (!event.contextTrace && event.steeringApplied!==false) Object.assign(patch, {detail:event.detail, retry:event.retry});
  if (event.draftStart) patch.draftStart = { text:run.text?.length ?? 0, thinking:run.thinking?.length ?? 0 };
  if (event.discardDraft) {
    patch.text = (run.text ?? '').slice(0, run.draftStart?.text ?? 0);
    patch.thinking = (run.thinking ?? '').slice(0, run.draftStart?.thinking ?? 0);
  }
  return patch;
}
