# CrewLink 贡献者与 AI Coding Agent 指南

CrewLink 是本机优先的桌面应用。一个人可在私聊或项目群里交办工作，也可按项目授权外部伙伴。先读[研发交接](docs/HANDOFF.md)和[产品需求](docs/PRD.md)，用当前代码、契约和实测区分现行行为与历史方案。版本号相同也可能对应不同构建。

## 1. 接手任务

先看 `git status --short`，确认自己负责的文件。保留别人的改动。根据任务选入口。

| 改动范围 | 先读 | 对照实现 |
| --- | --- | --- |
| 派单、消息、文件 | [产品需求 §3–4](docs/PRD.md)、[历史反例](docs/OFFICE-UPGRADE.md) | [协作引擎](packages/runtime/agent-engine.mjs)、[正式委派](packages/runtime/delegation.mjs)、[待发队列](electron/outbox-routes.mjs) |
| 桌面交互 | [Design System 2.0](docs/DESIGN-SYSTEM.md) 全站原语和第 0–3、7、12 节 | [公共组件](apps/desktop/ui.jsx)、[样式](apps/desktop/styles.css)、[检查脚本](scripts/check-css-tokens.mjs) |
| 接口、迁移、权限 | [契约与迁移背景](docs/wave1-backend-contracts.md)、[管家能力](packages/runtime/setup-tools.mjs) | [IPC 路由](electron/ipc-router.mjs)、[运行时](packages/runtime/README.md)、[权限预设](packages/shared/employee-permissions.js) |
| 跨人协作 | [项目直连](docs/M3-PARTNERS.md)、[团队站点](server/README.md) | [站点代码](server/)、[项目权限](packages/company-core/permissions.js) |
| 范围与验收 | [路线图](docs/ROADMAP.md)、[问题台账](docs/ISSUE-TRACKER.md)、[文档索引](docs/INDEX.md) | [脚本](package.json)、[测试](tests/) |

- 先查关联 Issue。中大型变更或成批问题先在台账查重，用下一个空闲的 `U-xxx` 写明现象、影响和验收条件。完成后追加复测步骤、结果和未验项。只要求登记时到此为止。
- 目标或技术路线仍有关键歧义时先对齐。小改动沿用现有做法。优先解决根因，复用已有机制，避免为局部现象再造配置、白名单或审批。
- 主控负责范围、分工、集成、复查和交付。大块编码、全仓排查、批量测试和长分析交给子代理，写清输入、文件边界、产出和验收条件。共享文件只指定一位合并人。没有代理能力时如实说明独立复核范围。
- **双审**用于重大架构调整、批量规则或模板升级、隐藏配置等深度审计。由一个模型实施或主审，另一个模型从需求和入口独立找反例。可采用 Astra 与 Claude Code（DeepSeek）组合。主控核实分歧，复现问题，再验修复。缺一方就写明未完成双审。不得把凭据、用户内容或私有仓库资料交给未授权服务。

### Issue 登记与双仓发布规矩

1. 所有需求、Bug 和体验改动都必须先在私有开发仓库查重并登记 GitHub Issue。标题须明确，正文写清复现步骤或需求背景及验收标准，打齐 `type:*`、`priority:*`、`status:*` 三类标签。
2. 私有仓库的开发与修复提交、PR 都必须用 `Fixes #N` 或 `Closes #N` 关联对应 Issue。合并会自动关单时，须先完成下述验收和回帖。
3. 在私有仓库完成定向测试、宿主机或真机实测并通过全部门禁后，将实测步骤、结果和证据回帖到 Issue，标记 `status:verified` 后关闭。
4. 确认无遗留问题且隐私检查确认零泄露后，方可用干净提交同步合入公开仓库，按需发版。公开内容不得包含私密路径、私密域名或个人隐私。
5. 公开仓库收到的外部 Issue 须先转入私有仓库跟踪，按上述流程修复、验收并合回公开仓库后，再回复并关闭原公开 Issue。

## 2. 不得回退的产品行为

1. 用户点名可以派活，员工之间走正式委派。正文提及不启动同事。按本群完整成员身份、可见范围和文件权限确认送达，重名不猜。疑问、答复和结果沿原单返回，允许修改后再审。禁止以参与过、返工次数、协作轮数或工具调用次数决定停工。工程验收条件不能变成用户的操作门槛。
2. 同群不同员工可并发，同一员工一次接一单。多人消息有一人忙则整条待发。默认排队，立即引导只作用于匹配的运行。停止只影响相关工作，保留并暂停相关待发，重启不自动续发。写入或外发结果不明先查回执，禁止整轮重放。
3. 文件名交系统默认应用打开，引用原消息改稿，先核对版本和权限。保留历史文件、已有批注、聊天看图、员工核验、业务草案和填报。不恢复已移除的工作总览与专属历史、重复文件卡、内置预览、独立批注编辑器、可视化选区或版本对照页。
4. [内置岗位](packages/company-core/builtin-templates.js)按 `kind === 'agent'` 计 16 个，[技能目录](packages/runtime/skill-registry.mjs)有 26 项，含 2 项管理、24 项业务。只用通用材料。升级保留本地覆写，已聘员工的工作说明须预览差异并明确确认后才同步。
5. 内部当轮显式选择已启用技能时，按确定的标记注入正文。普通目录只提供索引，模型可用 `read_skill` 按需读取。历史、引用或附件里的标记不能触发加载。外部仅能看到获准且未经本地改写的内置业务技能。核验实际模型请求，加载技能不授予工具权限。

## 3. 运行配置必须可查、可改、可核实

后台默认值、自动注入模型的规则和改变运行行为的配置，必须同时提供 **UI 查看与编辑**、**默认管家经所有者授权读写**。两端用同一份配置和权限策略。不能让旧字段、隐藏开关静默生效。缺入口时补齐，无用残留清理并验证迁移。

验收时从界面写入，在管家私聊回读，再反向修改，由界面回读。重启后检查实际请求或工具行为。补测普通员工、群聊、外部来源、撤权和过期版本。以[产品需求 §4.4](docs/PRD.md)为准，已配置的 MCP 可由管家经确认启停，凭据、服务地址和启动命令仅由本人在界面管理。禁止为追求两端一致把密钥传给模型。

## 4. 安全与分层

- `electron/main.mjs` 保持 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`、`webSecurity: true`、`webviewTag: false`。新增通道同步维护 `electron/preload.mjs` 白名单和主进程路由，校验发送方、身份与参数 Schema。错误脱敏，禁止暴露密钥、任意文件访问或 SDK 原始错误。系统安全存储不可用或降为明文时拒绝写入。
- 权限默认拒绝。本方员工分只读、工作区自动（默认）、自动代审、完全访问。本人直接交办或获准的内部正式委派在完全访问档可无沙箱执行本机程序。保留破坏性操作防护。项目上限只能收紧，可禁用代审。每个项目最多一位 AI 协调员，改派 `coordinator` 时原协调员降为 `executor`。
- 外部伙伴及其员工须逐项目明确授权，单独核对文件、下载和全部接收人。转派保留外部来源，绝不继承本方放行。历史、记忆和派生内容保留全部文件来源，使用前重新过滤。文件提交与撤权共用 `ProjectFileAuthSerializer`，执行时重核权限、真实路径、符号链接和版本。
- `packages/shared/` 只放无副作用纯函数。`apps/desktop/` 不直连 Node、Electron 或 runtime。Office、PDF 解析使用 [DocWorkerHost](electron/doc-worker-host.mjs) 隔离，保留超时和 RSS 保护，采样失败时禁止回退到主进程裸解析。Windows 短路径按 `scripts/verify-workers.mjs` 使用 `realpathSync.native` 规范化。

## 5. 桌面界面

遵守[全站 UI 原语](docs/DESIGN-SYSTEM.md#ui-contracts)。统一在 `apps/desktop/styles.css` 用 Token，字号 12/13/14/17/20px，展示数字 24/28px，圆角 6/8/10/14/18/999px。禁止小于 12px 和原生 `<select>`。改规则须同步更新规范、样式和门禁，禁止硬编码绕检。

- 群头像按身份去重取前 9 人，2–4 人用 2×2，5–9 人用 3×3。弹窗外层 `div.modal-body` 滚动，内层 `fieldset.modal-fieldset` 负责分组和禁用。
- 用「项目发起人」「协同成员」「只读观察者」。界面不露出 `Bot`、`DS`、`模型组合`、`项目房主`、`approval/required` 或原始下划线枚举。
- 真实窗口连续切页，核对标题、关闭按钮、对齐、长文本、焦点、末行与返回位置。覆盖亮暗主题、窄窗、滚动和中文输入。提供脱敏的改前、改后截图，单独注明模拟渲染和真机未验项。

## 6. 测试、提交和发布

Node.js ≥24，初次安装用 `npm ci`。开发、调试和测试每次新建临时 `CREWLINK_DATA_DIR`，不要读取、迁移或复用日常资料。桌面试跑另指定临时 Chromium 目录，见[贡献指南](CONTRIBUTING.md)。在仓库根目录执行四项门禁。

```sh
(
  set -e
  scratch="$(mktemp -d)"
  trap 'rm -rf -- "$scratch"' EXIT
  export CREWLINK_DATA_DIR="$scratch"
  npm run check:css-tokens
  npm run check:imports
  npm run build:renderer
  npm test
)
```

全部通过再交付。若环境禁止回环、进程采样或系统沙箱，记录失败测试与最小复现，换到允许相应能力的隔离环境复跑。禁止过滤失败、撤掉保护或把单跑结果计入全量通过数。

- 提交前检查差异和未跟踪文件。排除个人草稿、截图目录、系统元数据、模型缓存、打包文件、日志、数据库、凭据和私人地址。只在获准后用 `git add --` 明列本次文件，禁止 `git add -A`。提交说明写清行为及原因，PR 给出验证和未验项。提交、推送、发布与覆盖安装分别遵循当次授权。
- macOS arm64 用 `npm run package:mac`，Windows x64 在目标平台用 `npm run package:win`。向量缺失先跑 `node scripts/fetch-bundled-embedding.mjs`，macOS 随包语音另备 `node scripts/fetch-bundled-asr.mjs`。核对 [Windows 工作流](.github/workflows/build-windows.yml)的手动、定时与标签触发条件。安装验收与源码测试分开。原位升级须先退出、备份资料并保留可回滚应用，`npm run install:mac` 不自动备份。
- 两端按 [protect-release](scripts/protect-release.mjs) 编译主进程与 Worker 的 V8 字节码，用 AES-256-GCM 加密字节码和渲染 JS 分块，校验 ASAR 完整性。Worker 和 OCR 放在 `app.asar.unpacked`。[Fuses](scripts/release-fuses.mjs) 仅从 ASAR 加载，关闭 `NODE_OPTIONS` 和 Node CLI 调试参数，保留 `RunAsNode`。
- 两端都必须通过 [verify-release](scripts/verify-release.mjs)，检查 LICENSE、NOTICE 和第三方声明，要求 `unexpectedSource: 0`、`plaintextHits: 0`。这两个数字只代表规定范围内的扫描结果，加载器和预加载等有明确例外。
