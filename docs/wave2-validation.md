# Wave 2 前端交付与验证

日期：2026-12-08。实施依据为完整读取的 `docs/wave1-backend-contracts.md` 和用户指定的 `wave2-frontend-brief.md`。

本次完成 brief 实际列出的 17 组要求。原文标题称 24 项，正文沿用历史编号 1–24，但没有单列历史第 8 项；未据此虚构额外功能。

## 实施范围

| Brief 组 / 历史编号 | 实现 | 主要文件 |
| --- | --- | --- |
| A1 / 22 | 搜索输入清除内部焦点环，外框统一 focus-within，匹配加号高度 | SidebarRooms.jsx、chat-wave2.css |
| A2 / 23 | 项目成员九宫格头像：发起人、本机员工、外部成员；侧栏、标题、欢迎区、项目设置复用 | components/GroupAvatar.jsx、components/group-avatar.js、App.jsx、Workbench.jsx |
| B3 / 1、6 | 紧凑消息间距、1.55 行高、柔和双角色气泡；内部项目隐藏文件可见范围提示 | ChatParts.jsx、chat-wave2.css |
| B4 / 2 | 双角色和流式安全 Markdown；标题、粗斜体、删除线、代码复制、列表/任务、引用、分隔线、表格、HTTPS 链接与引用式链接 | components/Markdown.jsx、components/markdown.css |
| B5 / 3 | 无空思考/工具气泡；一个 run 只显示一个正文气泡，最终记录去重；输入区上方员工呼吸状态、2.6 秒轮换、按需过程查看 | ChatPane.jsx、ChatParts.jsx、chat-state.js |
| B6 / 4 | 悬停/键盘复制与引用；草稿独立引用条；项目引用选择员工，私聊不加 @；引用定位与高亮 | ChatPane.jsx、ChatParts.jsx |
| B7 / 7 | 整个聊天内容区拖放覆盖层；preload 获取路径后 stage；picker 暂存卡片；附件单独发送；图片通过房间内 preview 显示 | ChatPane.jsx、ChatParts.jsx |
| B8 / 11 | 输入区上方窄浮卡；审批分页/批量仅本次允许；选择题单/多选、自定义、确认/取消；处理后移除 | ChatParts.jsx、ChatPane.jsx |
| B9 / 5 | 私聊/群聊记录搜索入口；240ms 防抖、四类筛选、文件/图片空关键词浏览、文字高亮、结果跳转 | App.jsx、ChatParts.jsx |
| C10 / 12 | 工作台标题和标签固定，正文独立滚动 | Workbench.jsx、project-refinement.css |
| C11 / 13 | 文件卡片、目录 chip、空态、导入资料与打开目录 | Workbench.jsx、project-refinement.css |
| C12 / 14、15 | 项目发起人文案；紧凑单行成员、236px 列表滚动、数量；协调员即时互斥并以完整 Project 回读校正 | Workbench.jsx |
| C13 / 10、16、17 | 三档外部协作权限；文件授权独立保留；下载即时切换/失败回滚；邀请码固定反馈位避免成功时重排 | Workbench.jsx、Connections.jsx |
| D14 / 18 | API Key 下空隙收紧；模型搜索/计数/勾选/全选/清空/仅看已选；手动输入，保存仅保留选择 | ModelSettings.jsx、settings-wave2.js、settings-wave2.css |
| D15 / 19 | 员工详情分行展示供应商、模型、思考强度，长模型名横向查看 | PersonDetail.jsx |
| D16 / 9、24 | 置顶个人资料入口、左下编辑徽标、聊天/成员头像跳转资料；全局三档和项目覆盖；移除默认展开思考；许可排版 | Settings.jsx、App.jsx、Workbench.jsx、settings-wave2.css |
| E17 / 20、21 | 单一生效员工多选；全选/全不选；正文上方同步提示；保存/删除同排 | SkillsPanel.jsx、settings-wave2.js、settings-wave2.css |

共享接入还修改了 `main.jsx`、`api.js`（明确的浏览器预览数据）、`presentation.js`、`ui.jsx`。未修改本次开始时已有的 Wave 1 后端实现；`Workbench.jsx` 和既有测试中的先前改动均保留。

## 合同与实现决定

- IPC 继续通过 `invoke` 和既有事件订阅，不增加 renderer 文件系统访问。拖放只调用 `window.crewlink.getPathForFile`；发送附件使用 `{id}`，引用只传 `messageId`。
- 技能真实后端 `packages/runtime/skill-registry.mjs` 接受 `scope: 'all' | 'selected'`，与 brief 中 `employees` 字样不一致。提交按真实后端使用 `selected`，读取兼容员工子集；没有擅改后端枚举。
- 选择题没有独立取消 IPC；取消按钮调用 `chat:cancelRun`，按钮提示说明会停止本次回复。审批授权后仍遵循后端的再次发送“继续”机制。
- Markdown 无新增依赖。npm registry 在此环境返回 `ENOTFOUND`，因此使用安全 React 节点解析，覆盖 brief 指定语法，并补充硬换行和引用式链接。原 HTML 只显示为文本，不加载正文中的远程图片，不使用 `dangerouslySetInnerHTML`，链接只允许无凭据 HTTPS。这是明确支持的语法集合，未宣称通过完整 CommonMark/GFM conformance suite。
- 聊天组件在消息/团队/联结导航间常驻，房间草稿、附件、引用与事件订阅不会因切页消失。消息请求按房间/请求序号防止迟到覆盖；终态 run、已回答题和已决定审批不会被迟到事件或旧快照复活。
- 深浅色使用现有主题变量；动画提供 reduced-motion 降级。没有真实截图验收，见下方限制。

## 执行结果

| 命令 | 结果 |
| --- | --- |
| `npm run check:imports` | 通过，139 source files；原有 3 条动态导入提示保留 |
| `npm run build:renderer` | 通过，65 modules；正常生成 renderer 与 preload |
| 相关前端/组件测试（下方完整命令） | 63/63 通过 |
| `npm test` 默认并行（最终实现） | 246 项，243 通过，3 项 Office worker RSS 采样失败 |
| `node --test tests/m1-office-worker.test.mjs` | 9/9 通过 |
| `npm test -- --test-concurrency=1` | 246/246 通过，0 skip |
| `git diff --check` | 通过 |

相关测试命令：

```sh
node --test tests/wave2-chat.test.mjs tests/wave2-chat-flow.test.mjs \
  tests/wave2-markdown.test.mjs tests/settings-wave2.test.mjs \
  tests/settings-render.test.mjs tests/project-refinement-render.test.mjs \
  tests/employee-refinement-render.test.mjs tests/refinement-sidebar.test.mjs \
  tests/refinement-models.test.mjs tests/desktop-batch1-render.test.mjs \
  tests/m1-electron-ipc.test.mjs
```

新增测试覆盖 Markdown 安全/格式/复制/异常长输入、群头像布局和真实 principalId、技能映射、模型大清单过滤/密钥保存后裁剪、权限失败回滚、真实聊天组件的附件暂存/单附件发送/切房间异步完成/引用/事件卡片/终态去重、交互卡单多选/自定义/批量审批。旧 SSR 的个人资料标签断言按新文案更新。

并行失败为 `tests/m1-office-worker.test.mjs` 中真实隔离解析、修订与幻灯片文本、ZIP/PNG 拒绝后恢复三个测试，错误均为 `doc/rss-unavailable`。直接调用现有 `sampleProcessRss(process.pid)` 返回 `EPERM spawn EPERM`；其底层依赖 `/bin/ps`。并行负载使解析超过监视周期时触发该受限探针。单独与串行运行通过不代表此环境支持 RSS 采样；没有修改、跳过或放宽 worker 安全检查。

## 未完成的运行态验证

本轮无法启动真实浏览器截图/交互验收，三个尝试分别受阻：

- Vite：`listen EPERM: operation not permitted 127.0.0.1:5178`。
- Playwright CLI：无法写入受限的 `~/Library/Caches/ms-playwright/daemon/...`，返回 `EPERM`。
- Chrome 控制工具：`The browser access host is unavailable`。

因此，真实 Electron 文件选择器、拖放 File 路径、系统剪贴板/外部链接，以及 1280×840、窄窗口、深浅色截图仍需在可用宿主验证。本轮组件测试和 SSR 不能替代这项验收。为备用浏览器验证临时构建的独立页面未能打开，已清理，不计为验证证据。

未读取、启动或修改用户禁止的演示目录；本轮也没有启动实际用户 dataDir、连接真实模型或写入真实项目数据。
