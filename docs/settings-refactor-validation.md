# 设置页重构验证记录

日期：2026-12-08。依据用户逐项描述和源码实施；消息中没有附带可读取的六张截图。尚未完成浏览器视觉验收，不能标记为「100% 根治」。

## 已实施与边界

- 七页共用 16px 18px 卡片内边距、12px 间距、32px 次按钮和 34px 主按钮。设置表单移除分隔页脚；资料、目录行内保存，头像点击展开；主题分段控件和思考开关合并。
- 前端移除模型组、策略配置、供应商首字母方块；默认模型与思考强度双列自动保存。保留旧运行时模型组与数据兼容；员工明确选择默认或单模型时清除旧组绑定。
- 技能卡左侧两行文本、右侧固定操作区；内嵌搜索图标。宽度约束覆盖设置容器、卡片与操作区，窄屏导航多行排布。
- MCP 使用 14 款本地品牌风格 SVG、搜索、折叠卡、JSON 文件/文本和 URL 导入、员工挂载配置与加密保存。空授权为提示行，已有授权可展开撤销。
- MCP 凭证、URL 参数和进程参数通过 SecretService 加密，不存入公开元数据；失败回滚，导入默认停用且不覆盖已有项。新增测试覆盖这些行为。
- **MCP 仅完成配置管理。现有运行时没有 MCP 客户端连接与工具调用适配器。页面提示该边界，runtimeConnected 始终为 false；启用配置不等于服务连通。**
- 热力图前后端共用 20 周自然周日历，周一开头、周日结束，未来日期不可选，保留夏令时处理；图表铺满内容宽度。树状图高 160px，空数据单行显示。
- 浏览器预览提供七类供应商、技能、全部 MCP 目录；默认模型、主题、资料、技能与 MCP 配置可在页面内存中操作，刷新后重置，不建立外部连接或保存输入凭证。

## 最终门禁实测

执行请求的命令：`npm run check:imports && npm test && npm run build:renderer && git diff --check`。

| 检查 | 精确结果 |
| --- | --- |
| check:imports | PASS，115 个源文件，两个原有运行时动态导入提示 |
| npm test | 168 项，165 PASS，3 FAIL，0 skipped，0 cancelled |
| build:renderer | 链式命令在测试处中断；单独补跑 PASS，Vite 6.4.6，53 modules，835ms |
| git diff --check | 单独补跑 PASS |
| 本轮专项测试 | 26 项，26 PASS，0 FAIL |
| 浏览器脚本语法 | node --check scripts/browser/settings-review.js，PASS |

三个失败均来自 tests/m1-office-worker.test.mjs：

1. real isolated DocWorkerHost parses DOCX, XLSX and PDF concurrently with production RSS sampling
2. worker preserves tracked changes, slide texts and all auto-dispatch extensions
3. worker rejects real ZIP/PNG bombs and serves a legal document after each rejection

错误均为 doc/rss-unavailable。直接调用 /bin/ps 被沙箱拒绝；sampleProcessRss(process.pid) 返回 EPERM、spawn EPERM。第一个测试单独复验曾通过，但仅运行 129ms，短于 250ms 采样间隔，不能证明 RSS 采样可用。未修改 worker 资源保护或这些测试，也未跳过测试。

构建输出：CSS 53.33 kB（gzip 10.96 kB），JS 371.67 kB（gzip 121.38 kB）。

## 浏览器验收阻塞

- Vite 监听 127.0.0.1:5173 被拒绝：listen EPERM。
- Playwright 默认缓存目录不可写；改用临时缓存后 Chrome 仍 SIGABRT 退出。
- 备用浏览器工具报告 browser access host unavailable，未获得截图。
- 七页连续切换、实际溢出、展开布局、深浅主题及键盘路径均未完成实景验收。SSR 不能替代这些检查。

保留 scripts/browser/settings-review.js，计划检查六档宽度 × 七页共 42 个页面状态、弹窗几何稳定、卡片及操作区越界、主题、头像、模型自动保存与搜索。**脚本尚未运行。**

在允许启动服务和 Chrome 的环境中运行：

```sh
npm run dev:renderer -- --host 127.0.0.1
# 另一个终端，先到仓库根目录，再从临时目录启动。
review_script="$PWD/scripts/browser/settings-review.js"
cd "$(mktemp -d)" || exit 1
playwright-cli open http://127.0.0.1:5173
playwright-cli run-code --filename="$review_script"
playwright-cli close
```

截图输出在 /tmp/crewlink-settings-*.png，需逐张检查。保存失败、真实系统密钥存储、原生目录选择器、已有授权撤销和外部 MCP 服务连接本轮未实测。
