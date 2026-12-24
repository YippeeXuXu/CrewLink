# 设置缺陷修复验证记录

日期：2026-12-08。覆盖本轮 7 项请求；代码及自动化门禁已完成，真实浏览器视觉验收未完成。

## 已实现范围

- 供应商表单独立选择 `openai-compatible` / `anthropic`。六个厂商仅作名称、协议、地址快捷预设；旧 `vendor` 记录在读取时补齐协议与名称，保存、重启和两种协议模型查询均有回归测试。
- 启动自动同步及 `skill:syncLocal`、preload、技能页按钮贯通。默认目录为 `~/.agents/skills`、`~/.claude/skills`、`~/.codex/skills`、`~/.config/magpie/library/skills`。`CREWLINK_EXTRA_SKILL_DIRS` 使用平台路径列表分隔符；IPC 可传 `{ dirs: [...] }` 指定目录。
- 同步只读取受限大小的普通 `SKILL.md`，安全解析 frontmatter；受限目录链接按 canonical 路径去重。显式自定义扫描不允许逃离给定 roots；默认共享目录链接只允许有效 roots 或用户 home 内目标。不沿链接扫描目标子树，不接受文件链接或 FIFO。保留开关、挂载，默认不对外共享，正文更新撤销旧共享许可并同步前端草稿。
- 日历从 20 周窗口起点生成到今天，UI 过滤旧格式未来日期，不绘制未来格。范围切换保留面板与数据，仅调用 `usage:summary`，旧请求结果失效后不回写。
- 三款 IM 使用 32×32 彩色 SVG；14 个 MCP 显示名称统一。`mcp-catalog-pure.js` 直接复用数据模块，无独立名称副本。
- 资料头像 40×40，并修复旧 overlay 选择器误隐藏唯一头像的问题；偏好卡两行各 44px。
- 供应商删除、保存进入同一 flex 底栏，两者均 34px 高；拉取模型与添加均使用 32px 次按钮。

## 最终门禁

| 检查 | 结果 |
| --- | --- |
| `npm run check:imports` | 退出 0；115 个源文件通过；保留原有 2 处动态导入提示 |
| `npm run build:renderer` | 退出 0；53 modules transformed |
| `git diff --check` | 退出 0，无输出 |
| 用户指定的 7 个测试文件 | 61 tests / 61 pass / 0 fail / 0 skipped，退出 0 |
| `npm test`（单独运行） | 177 tests / 177 pass / 0 fail / 0 skipped，退出 0 |
| 浏览器验收脚本语法检查 | `node --check scripts/browser/settings-fixes-review.js`，退出 0 |

指定测试命令：

```sh
node --test tests/desktop-batch1.test.mjs tests/desktop-batch2.test.mjs tests/skill-registry.test.mjs tests/mcp-settings.test.mjs tests/settings-render.test.mjs tests/m1-electron-ipc.test.mjs tests/v2-wave1-runtime.test.mjs
```

实机只读同步：在内存 Registry 中识别 48 个本机技能，包含 Magpie 的 40/40 个有效入口，无遗漏。重复同步新增 0、更新 0。没有修改真实技能文件或应用数据库。

## 失败记录与限制

曾将指定测试和全量测试并行运行；全量当次 175/177，两个 Office worker 测试收到 `doc/rss-unavailable`。直接调用原有 `sampleProcessRss(process.pid)` 确认 `/bin/ps` 在本沙箱返回 `spawn EPERM`。Office 测试单独复跑 9/9，通过；随后全量单独复跑 177/177，通过。没有修改 Office worker、内存保护、测试阈值或跳过测试。单独全绿不证明沙箱内 RSS 采样可用。

真实浏览器验证受环境阻断：Vite 监听 `127.0.0.1:5178` 返回 `EPERM`；Playwright 默认缓存写入被拒绝；独立浏览器工具返回 `The browser access host is unavailable`。因此尚无本轮真实截图、0px Y-diff 测量、窄屏连续切页、所有设置开关或 Tab 零闪烁实测证据。SSR、组件状态测试和 CSS 源码检查不能代替这些验收。

已准备 `scripts/browser/settings-fixes-review.js`，在可用 Vite 预览标签页中用 `playwright-cli run-code --filename=...` 执行。该脚本用延迟的内存 IPC 验证真实 renderer，覆盖六档宽度的底栏对齐、资料卡尺寸、两种协议选项、旧请求竞态、面板节点保留、鼠标提示清理及暗色截图；本轮未实际执行，只有语法检查通过。现有 `scripts/browser/settings-review.js` 继续用于全部设置页连续切换。

## 独立复核

参见 `settings-fixes-review-r1.md` 和 `settings-fixes-review-r2.md`。FIFO 阻塞和共享撤销草稿回写两项阻断均已修复并独立复核；受限链接及 Magpie 全量识别的第二轮审查通过。第一轮临时组件状态复现现已纳入 `tests/settings-render.test.mjs`，不依赖临时脚本。
