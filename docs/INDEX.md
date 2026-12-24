# CrewLink 文档索引

从[首页](../README.md)试跑，从[贡献指南](../CONTRIBUTING.md)开始改代码。当前行为与已知限制见[交接](./HANDOFF.md)和[问题台账](./ISSUE-TRACKER.md#u208)。旧版本的验收结论只适用于当时的构建。

## 1. 必读入口（所有 Agent 上手前先读）

| 文档 | 用途 | 适合谁读 |
| :--- | :--- | :--- |
| [AGENTS.md](../AGENTS.md) | Coding Agent 接手指南：模块边界、安全硬约束、常用命令、已知坑与验收清单 | 所有开发/审查 Agent |
| [README.md](../README.md) | 项目简介、快速启动、数据边界和协作示例 | 所有人 |
| [办公升级计划](./OFFICE-UPGRADE.md) | 参考 DS Bot 调研确定的协作、恢复、排队、文件改稿与验收方法 | 产品、工程与验证 |
| [设计系统 2.0](./DESIGN-SYSTEM.md) | 全站视觉、原有操作去向、聊天状态和各页验收 | 设计、前端与验证 |
| [产品需求](./PRD.md) | 角色、用户路径、已交付能力、本轮目标与权限边界 | 产品、前端与后端 |
| [产品限制清单](./PRODUCT-LIMITS-AUDIT.md) | 52 条原始发现与[本次处置记录](./ISSUE-TRACKER.md#limits-work) | 产品 / 开发 / 测试 |
| [问题台账](./ISSUE-TRACKER.md) | 历史问题、复测步骤、当前未验项 | 研发与验收 |
| [docs/ROADMAP.md](./ROADMAP.md) | 当前基线、近期验证、中长期共建方向和维护方式 | 架构 / 规划 Agent |

---

## 2. 架构、接口契约与技术选型

| 文档 | 核心内容 |
| :--- | :--- |
| [运行时与 IPC 契约](./wave1-backend-contracts.md) | 当前接口、正式委派与回传、队列与答题、系统打开文件及退改的依赖、用量归属与迁移边界 |
| [docs/P2P-SPIKE.md](./P2P-SPIKE.md) | 零服务器 P2P 选型实测报告（`hyperswarm` vs `@number0/iroh@1.2.0`，解释为何 M3 选型 iroh） |
| [docs/ASSET-PROVENANCE.md](./ASSET-PROVENANCE.md) | 代码来源、开源依赖与 `Apache-2.0` 许可边界说明 |
| [packages/runtime/README.md](../packages/runtime/README.md) | 运行时模块结构说明 |

---

## 3. 代码目录速查地图

```text
CrewLink/
├── apps/desktop/                 # React 19 + Vite 渲染层（所有桌面端界面）
│   ├── App.jsx                   # 顶层外壳、导航、全局弹窗路由
│   ├── ChatPane.jsx / ChatParts.jsx / chat-state.js  # 聊天流、Markdown、引用、附件、悬浮卡、搜索
│   ├── use-chat-outbox.js / DocumentActions.jsx # 待发队列、立即引导、系统打开与文件菜单
│   ├── Workbench.jsx             # 右侧项目工作台（文件 / 成员与联结 / 项目设置）
│   ├── PersonDetail.jsx          # 员工与外部伙伴详情右栏
│   ├── SidebarRooms.jsx          # 左侧置顶/群聊/私聊与对话搜索
│   ├── Team.jsx / EmployeeForm.jsx # 团队、岗位模板库、新建引导与头像选择器
│   ├── Connections.jsx           # 联结页（加入联结、紧凑列表、本机身份）
│   ├── Settings.jsx / SettingsPanels.jsx # 分组设置页、个人资料、权限模式、网络/记忆/IM
│   ├── ModelSettings.jsx         # 模型供应管理、多选过滤、测试连接与默认模型
│   ├── SkillsPanel.jsx           # 全局技能库、启停、同步与正文编辑
│   ├── McpPanel.jsx              # MCP 服务折叠卡片管理
│   ├── UsagePanel.jsx / usage-layout.js # 52 周 Codex 风格热力图与用量柱状图
│   ├── components/               # GroupAvatar（3×3 宫格）、Markdown、PixelAvatar、Select（Top Layer / inline）、CrewLinkLogo
│   └── styles.css                # 唯一收口设计系统样式（受 check:css-tokens 守卫）
├── electron/                     # Electron 主进程与安全壳
│   ├── main.mjs                  # 窗口安全配置、生命周期、主进程装配
│   ├── preload.mjs               # 最小白名单桥接（invoke / onEvent / getPathForFile）
│   ├── ipc-router.mjs            # 全量 IPC Schema 校验与错误脱敏
│   ├── desktop-service.mjs       # IPC 路由到运行时服务层的适配与事件推送
│   ├── outbox-routes.mjs / delivery-routes.mjs # 草稿与待发持久化、版本核验与系统打开
│   ├── secret-service.mjs        # 基于 safeStorage 的 OS 密钥加密落盘
│   └── doc-worker-host.mjs / doc-worker-entry.mjs # 隔离 utilityProcess 文档解析守护（RSS/超时强杀）
├── packages/
│   ├── core/contracts/           # Fail-Closed ActorContext、PolicyEngine、RunLedger、FileAuthSerializer
│   ├── runtime/                  # AgentEngine（pi-ai/pi-agent-core）、WorkspaceStore（node:sqlite）、
│   │                             # ProviderRegistry、ApprovalGateway、PermissionPolicy、FileCommitGateway、
│   │                             # ChatAttachments、ChatInteractions、ChatSearch、VisionOCR、SkillRegistry、
│   │                             # Delegations、DeliveryStore、SetupTools、UsageLedger
│   ├── office/                   # 纯 JS Office/PDF 解析与生成（含 ZIP/PNG 炸弹防护）
│   ├── memory/                   # 本地记忆与向量检索纯逻辑（M2 接线）
│   ├── shared/                   # 跨端无副作用工具（provider-auth、model-reasoning、usage-calendar、search-preview、english-names）
│   ├── company-core/             # 剥离 DSH 后的纯公司核心数据结构
│   ├── integrations/             # IM 集成接口层（M2 接线）
│   └── p2p/                      # P2P 联邦验证与占位层（M3 接线）
├── skills/                       # 内置技能原稿，用户改动保存在本机 SQLite
├── scripts/
│   ├── check-imports.mjs         # 分层导入边界静态检查
│   ├── check-css-tokens.mjs      # 生效的字号、圆角、主题和对比度检查
│   └── package-mac-app.mjs       # macOS CrewLink.app 打包与安装脚本
├── build/                        # 应用图标（icon.svg / icon.png / icon.icns / icon.ico）
├── .github/workflows/            # build-windows.yml（Windows x64 NSIS + zip 云端自动构建）
├── server/                       # 可选的单机团队站点与部署脚本
└── tests/                        # node:test 单测、集成与安全回归测试
```

---

## 4. 里程碑验证与独立审查留痕

> 以下为各阶段实际跑过的测试、安全复核与视觉审计记录，修改对应模块时可对照防回归：

| 阶段 | 验证与审查文档 |
| :--- | :--- |
| 0.4.0-preview.1 | [路线图 30 主题、独立审查与发布验证](./M4-PREVIEW-VALIDATION.md) · [公司与迁移](./M4-PROFILES.md) · [会议](./M4-MEETINGS.md) · [图片](./M4-IMAGES.md) · [模板](./M4-EXCHANGE.md) · [负载与复盘](./M4-RETROSPECTIVE.md) |
| 跨端服务 | [项目直连](./M3-PARTNERS.md) · [团队站点部署](../server/README.md) · [手机伴侣部署](./M4-COMPANION.md) |
| M2.1 A（群聊静默、确认卡、外部权限和单次审批） | [试用范围、工程验证和未验项](./M2.1-A-VALIDATION.md) |
| P2P 选型 | [docs/p2p-spike-review-r1.md](./p2p-spike-review-r1.md) |
| M1 桌面端初版验收 | [docs/BATCH1-DESKTOP-ACCEPTANCE.md](./BATCH1-DESKTOP-ACCEPTANCE.md)、[docs/DESKTOP-REFINEMENT-VALIDATION.md](./DESKTOP-REFINEMENT-VALIDATION.md) |
| 设置页重构 | [docs/settings-refactor-validation.md](./settings-refactor-validation.md)、[docs/settings-fixes-validation.md](./settings-fixes-validation.md) |
| Wave 1（权限/附件/OCR/搜索/管家工具） | [docs/wave1-validation.md](./wave1-validation.md)、[docs/wave1-review-r1.md](./wave1-review-r1.md)、[docs/wave1-review-r2.md](./wave1-review-r2.md) |
| Wave 2（聊天/工作台/模型/技能前端） | [docs/wave2-validation.md](./wave2-validation.md) |
| 设计系统 Token 与视觉重构 | [docs/design-system-validation.md](./design-system-validation.md)、[docs/design-review-r1.md](./design-review-r1.md)、[docs/design-review-r2.md](./design-review-r2.md) |
| Batch 23（剪贴板/续跑/下拉/本地网关/用量） | [docs/batch23-validation.md](./batch23-validation.md)、[docs/batch23-review-r1.md](./batch23-review-r1.md)、[docs/batch23-review-r2.md](./batch23-review-r2.md) |
