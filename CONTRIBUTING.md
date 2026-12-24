# 参与 CrewLink

欢迎提交可复现的问题、小修复和完整功能。可以带着自己的 AI Coding Agent 开发。项目按 [Apache-2.0](LICENSE) 授权，请只贡献你有权公开的内容，保留第三方来源、许可和改动说明。

## 本地启动

准备 Git 和 Node.js 24 或更新版本。Fork 后在自己的副本根目录运行以下命令。示例适用于 macOS 的 zsh 或 Bash。

```sh
npm ci
npm run build:renderer
trial="$(mktemp -d)" && CREWLINK_DATA_DIR="$trial" npm start -- --user-data-dir="$trial/chromium"
```

试跑使用空白资料。首次派活前在「设置 → 模型与引擎」配置服务。请用虚构项目和文件，避免把真实材料发给模型。完全退出后，确认 `printf '%s\n' "$trial"` 显示的是本次新建的临时目录，再在同一终端执行 `rm -rf -- "${trial:?}" && unset trial`。不要清理任何日常应用目录。

要调试渲染层，可在另一终端运行 `npm run dev:renderer`，在上面的启动命令中给 `npm start` 同时设置 `CREWLINK_DEV_ORIGIN=http://127.0.0.1:5173`。修改后手动刷新。不要直接改 `dist/`。本机模型可按需用 `node scripts/fetch-bundled-embedding.mjs` 和 `node scripts/fetch-bundled-asr.mjs` 准备，首次下载需要联网。站点部署见 [server/README.md](server/README.md)。

## 让 Agent 接手

先读 [AGENTS.md](AGENTS.md) 与 [Design System 2.0](docs/DESIGN-SYSTEM.md)，再看[产品需求](docs/PRD.md)和[相关测试](tests/)。可以把下面这段和 Issue 一起交给 Agent。

> 先复现问题，指出影响哪些人和文件。沿用现有权限、组件和测试隔离方式，补一个修复前会失败的用例。说明改了什么、实际跑过哪些检查、还有哪些场景没测。保留其他人的工作，不提交或发布。

较大的改动请先在 [Issues](https://github.com/YippeeXuXu/CrewLink/issues) 说明场景和验收结果，按工程约定查重、登记与复核。小修复可直接提 PR。请勿在公开 Issue 里贴密钥、原始日志、私有网络信息或未脱敏的截图。

## 四项工程门禁

在仓库根目录用新建的隔离资料运行。下面的子 shell 在结束时只清理自己创建的目录。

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

前两项检查界面规范、相对导入和遗留引用。构建同时生成渲染端与预加载脚本。全量测试包含真实子进程、本机回环和权限检查。若环境拒绝，记录系统、Node 版本、用例和脱敏后的错误，保留保护逻辑，在具备相应能力的环境复验。

## 提交 PR

- 用一句话说明用户遇到的问题，附复现步骤和修复后的预期。列出四项结果，区分失败、跳过与未测。
- 改界面请附同一场景改前、改后截图，检查亮暗、窄窗、连续切页和滚动到底。改权限或数据迁移请补撤权、失败恢复与旧资料兼容的反例。
- 提交前看 `git status --short` 和 `git diff --check`，只明列需要提交的文件。去掉个人资料、缓存和构建产物。不要把发行包、模型权重、客户样本或录音带入 PR。
