// Only these actions have adapters. The remote service must still declare support at call time.
export const MCP_ACTION_LABELS = Object.freeze({
  'tools/list':'查看工具目录',
  'tools/call':'调用目录中的工具',
  search_documents:'查找文档',
  get_document:'读取文档',
  list_events:'查询日程',
  create_draft:'新建草稿',
  'resolve-library-id':'查询开发库文档索引',
  issue_read:'查看议题',
});
const office = Object.freeze(['search_documents','get_document','list_events','create_draft']);
export function mcpActions(id, transport) {
  if (!['stdio','streamable-http','sse'].includes(transport)) return [];
  const shortcuts = id === 'github' ? ['issue_read'] : id === 'context7' ? ['resolve-library-id'] :
    id === 'dingtalk-mcp' ? office : [];
  return ['tools/list','tools/call',...shortcuts];
}

export const MCP_ERRORS = Object.freeze({
  'mcp/unavailable':'外部服务未就绪，请检查服务地址、网络、授权和已启用的操作。未取得结果。',
  'mcp/program':'无法启动本机 MCP 程序，请核对安装位置和执行权限。',
  'mcp/protocol':'服务没有返回有效的 MCP 协议响应，请核对传输方式和服务版本。',
  'mcp/http':'MCP 服务未接受连接，请核对服务地址和请求方式。',
  'mcp/unauthorized':'MCP 服务拒绝授权，请检查凭据或服务权限。',
  'mcp/quota':'MCP 服务可用额度不足，请在设置中核对 API Key 和服务配额，或等额度恢复后再试。',
  'mcp/rate-limited':'MCP 服务请求过于频繁，请稍后再试。',
  'mcp/endpoint':'服务要求跨站提交请求，已阻止传送凭据。',
  'mcp/timeout':'MCP 服务响应超时，请检查网络或本机程序是否正常启动。',
  'mcp/disconnected':'MCP 服务在响应前断开，请检查服务运行状态。',
  'mcp/too-large':'服务返回的工具目录或结果过大，请缩小查询范围。',
  'mcp/rejected':'服务明确返回操作失败，请核对工具、参数或权限。',
  'mcp/invalid-arguments':'服务拒绝了调用参数，请按工具目录中的参数格式重填。',
  'mcp/not-listed':'当前服务未提供该工具，请重新查看工具目录。',
});
