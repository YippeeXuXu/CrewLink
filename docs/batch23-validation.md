# Batch 23 实现与验证记录

日期：2026-12-08。依据 `batch23-astra-brief.md` 全文；其标题写 23 项，正文实际编号为 1–21，以下按正文逐项对应。代码已实现，当前环境可运行的门禁和定向测试通过；真实 Electron 操作与视觉验收仍待宿主机完成。

## 实现对应

| 编号 | 实现 | 主要文件 |
| --- | --- | --- |
| 1 | 全站开关统一 32×20 轨道、16px 白色滑块，定位与位移对称 | `apps/desktop/styles.css` |
| 2 | 原生剪贴板 IPC、受信任调用校验、UTF-8 ≤1MB、preload allowlist；统一复制助手优先调用 Electron，浏览器 fallback | `electron/{main,desktop-service,ipc-router,preload}.mjs`、`apps/desktop/clipboard.js`、`components/Markdown.jsx` |
| 3–4 | 群聊引用选择原作者，私聊不增加 @；复制/引用/过程常驻消息正文左下 | `chat-state.js`、`ChatPane.jsx`、`ChatParts.jsx`、`styles.css` |
| 5 | 审批等待保留原 run/tool call，批准后继续原员工；取消可中断等待；choice 保留原 run。并发一次授权用尽后显示新卡，员工 A 的一次授权不能被 B 消费，项目授权保持明确的跨员工范围 | `packages/runtime/{agent-engine,approval-gateway}.mjs` |
| 6 | 聊天反馈在 composer 上方同一浮层区域显示，约 2.2 秒消失；全局及联结反馈改为底部提示，移除顶部横幅 | `App.jsx`、`ChatPane.jsx`、`Connections.jsx`、`styles.css` |
| 7 | 解析 HTTP(S) hostname 判断 localhost/127.0.0.1/[::1]，无 Key 可保存、测试、发现、聊天并显示 ready；实际 Pi 请求不附带占位凭据 | `packages/shared/provider-auth.js`、`provider-registry.mjs`、`workspace-store.mjs`、`presentation.js` |
| 8 | preset、URL、协议变更清空旧模型与不再适用的凭据；发现结果替换列表，表头显示全选/清空。跨 endpoint 不复用旧 Key，等价规范化地址可保留 | `ModelSettings.jsx`、`provider-registry.mjs` |
| 9 | 嵌套 modal 限高 `min(620px,76vh)`，供应模型列表限高 180px | `ui.jsx`、`styles.css` |
| 10–13 | composer 外层唯一焦点环，textarea 48–192px 自动增长并响应宽度变化，28px 工具栏；仅消息区 blur(3.5px)+透明度淡化，右侧详情层级高于卡片 | `ChatPane.jsx`、`styles.css` |
| 14 | 空查询默认媒体/文件，图片缩略图网格、文件列表、成员及类别筛选；任务列表前缀从搜索摘要去除 | `ChatParts.jsx`、`packages/runtime/chat-search.mjs`、`packages/shared/search-preview.js` |
| 15 | 暗色头像保留各自淡彩底色与细描边 | `components/PixelAvatar.jsx`、`styles.css` |
| 16 | 顶栏本机身份，单行加入表单和内联校验，紧凑联结行、展开权限、搜索/状态筛选；项目沿用 GroupAvatar | `App.jsx`、`Connections.jsx`、`styles.css` |
| 17 | 热图 12px 正方格、3px 间隙、7 行；下方替换为带标签和提示的柱状图 | `UsagePanel.jsx`、`styles.css` |
| 18 | 员工/模板技能改为可搜索多选、全选/全不选、简短已选摘要，保留全员技能约束；删除模型能力灰文 | `EmployeeForm.jsx`、`ModelSettings.jsx`、`components/Select.jsx` |
| 19 | 头像选项只展示图像，移除岗位名称和 title；头像区域可滚动 | `components/PixelAvatar.jsx`、`styles.css` |
| 20 | modal 正文统一 padding、收缩与滚动；自定义选择器、多选、动作菜单、@ 菜单使用原生 popover top layer 脱离 overflow 裁切，并做视口碰撞定位。保留 modal DOM 归属以避免原生 dialog 的 inert/focus 问题 | `ui.jsx`、`components/{Select.jsx,dropdown-position.js}`、`styles.css` |
| 21 | PersonDetail 关闭/编辑同行，展开全文左对齐；技能展开箭头旋转；工作台设置图标及 tooltip | `PersonDetail.jsx`、`SkillsPanel.jsx`、`Workbench.jsx`、`styles.css` |

上述桌面文件路径均相对于 `apps/desktop/`。GroupAvatar 的 5–9 人 3×3 拼图实现未改动。没有降低 Electron sandbox、contextIsolation、IPC allowlist 或外部联结 fail-closed 边界。

## Modal / dropdown 源码盘点

已检查共用 Modal/Form、Settings、供应编辑、员工创建/编辑/删除、模板默认、项目创建/设置、文件下载确认、图片/文件预览、消息过程、联结确认，以及头像选择区。Settings 保留内部正文滚动；表单正文可收缩滚动、页脚独立；普通确认正文补齐水平 padding。

已检查 CustomSelect、GroupedModelSelect、MultiSelect、ActionMenu、MentionMenu 的调用点：模型供应、全局/员工/模板模型、技能分配、联结权限与状态、项目成员角色与外部权限、网络模式、聊天对象及搜索成员。共用浮层处理 top layer、resize/scroll 重定位、上下翻转、最大高度、Escape 和外部点击；菜单及技能搜索清空后重新测量内容高度。

这是源码、SSR 和逻辑测试覆盖，不等同于逐个控件已通过真实浏览器滚动、焦点和像素验收。

## 最终通过的验证

- `npm run check:css-tokens`：通过；字号 `[12,13,14,16,20]`、圆角 `[6,8,12,16]`，小于 12px 的字号为 0。
- `npm run check:imports`：通过，150 个源文件；报告 3 处需运行时解析的动态导入，不是失败。
- `npm run build:renderer`：通过，66 modules；构建产物由 Vite 生成，未手改。
- 下列定向测试共 **133 pass / 0 fail**：主集 127、剪贴板/IPC/SSR 子集 4、真实 Pi loopback 子集 2。Pi 使用注入 fetch 验证请求，不代表真实远端模型服务可用性验收。
- `git diff --check`：通过。

复现命令（临时目录限定在仓库内）：

```sh
mkdir -p .tmp/batch23-verification .tmp/batch23-ipc .tmp/batch23-provider
npm run check:css-tokens
npm run check:imports
npm run build:renderer
TMPDIR="$PWD/.tmp/batch23-verification" node --test \
  tests/batch23-*.test.mjs tests/clipboard.test.mjs tests/chat-search.test.mjs \
  tests/design-system.test.mjs tests/employee-refinement-render.test.mjs \
  tests/project-refinement-render.test.mjs tests/refinement-models.test.mjs \
  tests/refinement-runtime.test.mjs tests/settings-render.test.mjs \
  tests/settings-wave2.test.mjs tests/wave2-chat.test.mjs \
  tests/wave2-chat-flow.test.mjs tests/wave2-markdown.test.mjs \
  tests/m1-runtime-security.test.mjs tests/desktop-batch1.test.mjs \
  tests/desktop-batch1-render.test.mjs tests/desktop-batch2.test.mjs
TMPDIR="$PWD/.tmp/batch23-ipc" node --test \
  --test-name-pattern='native clipboard|preload exposes|every desktop channel|renderer SSR' \
  tests/m1-electron-ipc.test.mjs
TMPDIR="$PWD/.tmp/batch23-provider" node --test \
  --test-name-pattern='provider base URLs|loopback gateways' tests/v2-wave1-runtime.test.mjs
```

## 失败记录和验证限制

1. 初始更广的定向运行得到 128 pass / 18 fail。4 项是 UI 调整后测试 fixture/旧渲染预期问题，已修正并包含在最终通过集。其余 14 项涉及加密 Key 持久化，当前卷不能落实权限 0600，SecretService 按既有边界拒绝保存；这些完整路径不能算通过。仓库内独立探针执行 write(mode 0600) + chmod(0600)，stat 实际仍为 0777。没有为通过测试而弱化 SecretService。
2. Vite 开发服务器监听 `127.0.0.1:5173` 被 sandbox 以 EPERM 拒绝；CUA 未提供可用浏览器/应用，服务启动也不可用。因此真实 Electron 剪贴板读回、明暗主题、多视口、所有 modal/dropdown 连续操作及底部按钮可达性仍需宿主机验证，未宣称视觉已验收。
3. 没有运行完整 `npm test`。按 brief，由协调方在真实宿主机运行全套；需使用支持 0600 权限的测试数据目录，并保持既定禁止访问目录不变。
4. 只读参考的 `deep-view.js` 是拆分模块的导入入口；本次读取该入口和其直接可见信息，未修改参考项目，也未将其视为已实际渲染对照。
5. 审批续跑保留当前仍活跃的 run；应用重启后已经没有活跃 run 的历史审批卡不会自动重放旧任务。本次未引入跨进程任务恢复机制。

## 独立审查及修复状态

使用独立对抗审查流程。保留 [R1](batch23-review-r1.md) 与 [R2](batch23-review-r2.md) 原始审查记录，不覆盖历史结论：

- R1 B1-1（切换 endpoint 复用旧凭据）已修复，R2 独立复验关闭；新增 `batch23-provider-credentials.test.mjs`。
- R1 B1-2（共用审批卡的并发 run 无法继续）已修复，R2 独立复验关闭；runtime-security 并发回归通过。
- R2 B1-3（B 抢先消费 A 的一次批准）已按复现增加回归、修复 grant 的 employeeId 匹配；最终源员工隔离及项目级授权两项测试通过，并重跑完整定向集。最后一次独立复核调用被平台自动安全审查以“可能涉及网络安全风险”拦截，故该项有执行者测试证据，但没有独立复核关闭结论。

## 写入范围与清理

源码、测试、审查与本记录均写在 CrewLink。未访问或修改既有演示数据目录。

发现一次执行偏差：最初运行仓库既有 `refinement-runtime.test.mjs` 时，该测试使用硬编码的临时目录，忽略了 TMPDIR，测试在仓库外创建并自行清理了临时目录。这不符合用户“所有写入仅限 CrewLink”的要求，不能宣称全程无外部写入。已将该测试改为遵循 `tmpdir()`，并修正先关闭数据库再删除测试目录的清理顺序。之后运行均将 TMPDIR 指向仓库内；本轮仓库内临时测试目录和原始日志收尾删除，仅保留本记录和审查报告。
