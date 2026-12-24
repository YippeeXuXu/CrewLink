const ref = name => `$CREWLINK_SECRET_${name}`
const secretField = (key, label, required = true) => ({ key, label, secret: true, secretName: key, placeholder: label, required, kind: 'secret' })

export const MCP_CATEGORIES = [
  { id: 'productivity', title: '通用效率' },
  { id: 'dev', title: '研发与数据' },
  { id: 'cn-office', title: '国产办公生态' },
]

export const MCP_CATALOG = [
  {
    tier: 'tier1_zero_env', requiresRuntime: [],
    id: 'github', name: 'github-mcp', title: 'GitHub', category: 'productivity',
    summary: '访问代码仓库、Issues 与 Pull Requests。', transport: 'streamable-http',
    url: 'https://api.githubcopilot.com/mcp/',
    headers: { Authorization: `Bearer ${ref('GITHUB_TOKEN')}`, 'X-MCP-Toolsets': 'context,repos,issues,pull_requests' },
    fields: [secretField('GITHUB_TOKEN', 'GitHub Token')],
  },
  {
    tier: 'tier1_zero_env', requiresRuntime: [],
    id: 'amap', name: 'amap', title: '高德地图', category: 'productivity',
    summary: '查询地点、路线与地图信息。', transport: 'streamable-http',
    url: `https://mcp.amap.com/mcp?key=${ref('AMAP_MAPS_API_KEY')}`, fields: [secretField('AMAP_MAPS_API_KEY', '高德 API Key')],
  },
  {
    tier: 'tier1_zero_env', requiresRuntime: [],
    id: 'context7', name: 'context7', title: 'Context7', category: 'dev',
    summary: '查询最新的开发库文档；API Key 可选。', transport: 'streamable-http', url: 'https://mcp.context7.com/mcp',
    headers: { CONTEXT7_API_KEY: ref('CONTEXT7_API_KEY') }, fields: [secretField('CONTEXT7_API_KEY', 'Context7 API Key', false)],
  },
  {
    tier: 'tier1_zero_env', requiresRuntime: [],
    id: 'dingtalk-mcp', name: 'dingtalk-mcp', title: '钉钉', category: 'cn-office',
    summary: '连接钉钉提供的 MCP 服务地址。', transport: 'streamable-http', url: '${URL}',
    headers: { Authorization: `Bearer ${ref('DINGTALK_MCP_TOKEN')}` },
    fields: [{ key: 'URL', label: 'MCP 服务地址', placeholder: 'https://mcp.dingtalk.com/...', required: true, kind: 'text' }, secretField('DINGTALK_MCP_TOKEN', '钉钉 MCP Token', false)],
  },
  {
    tier: 'tier1_zero_env', requiresRuntime: [],
    id: 'bocha-search', name: 'bocha-search', title: '博查搜索', category: 'cn-office',
    summary: '搜索中文网页与信息。', transport: 'streamable-http', url: 'https://mcp.bochaai.com/mcp',
    headers: { Authorization: `Bearer ${ref('BOCHA_API_KEY')}` }, fields: [secretField('BOCHA_API_KEY', '博查 API Key')],
  },
  {
    tier: 'tier1_zero_env', requiresRuntime: [],
    id: 'baidu-map', name: 'baidu-map', title: '百度地图', category: 'cn-office',
    summary: '查询百度地图地点与路线。', transport: 'streamable-http',
    url: `https://mcp.map.baidu.com/mcp?ak=${ref('BAIDU_MAP_API_KEY')}`, fields: [secretField('BAIDU_MAP_API_KEY', '百度地图 API Key')],
  },
]

